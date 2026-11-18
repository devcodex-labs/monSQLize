#include <node_api.h>
#include <sqlite3.h>
#include "codec.h"
#include "observer-api.h"
#include "observer-functions.h"
#include "sql-boundary.h"

#include <atomic>
#include <algorithm>
#include <cmath>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <utility>
#include <variant>
#include <vector>
#include <unordered_set>
#include <unordered_map>

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

extern "C" const char *monsqlize_sqlite_engine_build_hash(void);
extern "C" int monsqlize_sqlite_text_size(sqlite3_stmt *, int, sqlite3_uint64 *);

namespace {

using Bytes = std::vector<unsigned char>;
using Value = std::variant<std::nullptr_t, int64_t, double, std::string, Bytes>;
enum class Action { Open, OpenNamed, Execute, InspectSql, CommitBefore, LoadExtension, ObserverActivate, ObserverRevoke, Close, InspectHandoff, ReleaseLease };
enum class Gate { Host, Handoff, Runtime, Draining, Quarantined, Closed };

struct Work;
struct Reservation;
struct Handoff;
struct Lease;
struct ConnectionView;

std::atomic<uint64_t> nextAuthority{0};

std::string authorityIdentity() {
    unsigned char bytes[16];
    sqlite3_randomness(sizeof(bytes), bytes);
    constexpr char digits[] = "0123456789abcdef";
    std::string value;
    for (const auto byte : bytes) {
        value.push_back(digits[byte >> 4]);
        value.push_back(digits[byte & 15]);
    }
    return value + "-" + std::to_string(++nextAuthority);
}

struct MemoryEntry {
    uint64_t generation = 0;
    size_t references = 0;
};

struct Registry {
    std::mutex mutex;
    const std::string authority = authorityIdentity();
    uint64_t nextMemory = 0;
    std::unordered_map<std::string, MemoryEntry> memory;
    std::unordered_set<void *> live;
    std::unordered_set<void *> operations;
    std::unordered_set<void *> handoffs;
    std::unordered_set<void *> leases;
    std::unordered_set<void *> views;
};

struct Connection {
    std::shared_ptr<Registry> registry;
    sqlite3 *db = nullptr;
    Work *active = nullptr; // Read and changed only on the JavaScript thread.
    uint64_t lastToken = 0;
    uint64_t nextToken = 0;
    std::unordered_set<Reservation *> pending;
    size_t settling = 0;
    bool closing = false;
    std::atomic<bool> closed{false};
    Gate gate = Gate::Host;
    Handoff *handoff = nullptr;
    Lease *lease = nullptr;
    std::string memoryName;
    uint64_t memoryGeneration = 0;
    bool namedMemory = false;

    void releaseMemory() {
        if (!namedMemory) return;
        std::lock_guard<std::mutex> guard(registry->mutex);
        auto found = registry->memory.find(memoryName);
        if (found != registry->memory.end() && --found->second.references == 0) registry->memory.erase(found);
        namedMemory = false;
    }

    ~Connection() {
        if (registry) {
            std::lock_guard<std::mutex> guard(registry->mutex);
            registry->live.erase(this);
        }
        if (db) sqlite3_close_v2(db);
        releaseMemory();
    }
};

enum class ReservationState { Reserved, Running, Settling, Settled };

struct Reservation {
    Connection *connection = nullptr;
    Lease *lease = nullptr;
    napi_ref handle = nullptr;
    Action action = Action::Execute;
    uint64_t token = 0;
    ReservationState state = ReservationState::Reserved;
};

struct Handoff {
    Connection *connection = nullptr;
    napi_ref handle = nullptr;
    bool retired = false;
    bool clean = false;
    bool readonly = false;
    bool foreignKeys = false;
    int64_t synchronous = 0;
    int64_t busyTimeout = 0;
    std::string journal;
};

struct Lease {
    Connection *connection = nullptr;
    napi_ref handle = nullptr;
    bool owned = false;
    bool retired = false;
    bool readonly = false;
    bool foreignKeys = false;
    int64_t synchronous = 0;
    int64_t busyTimeout = 0;
    std::string journal;
};

struct ConnectionView {
    Connection *connection = nullptr;
    napi_ref lease = nullptr;
};

struct Snapshot {
    bool clean = false;
    bool readonly = false;
    bool foreignKeys = false;
    int64_t synchronous = 0;
    int64_t busyTimeout = 0;
    std::string journal;
    std::string filename;
    std::string identity;
    std::string sourceKind;
};

struct BridgeError : std::runtime_error {
    const char *code;
    BridgeError(const char *code, const char *message) : std::runtime_error(message), code(code) {}
};

struct SQLiteFailure : std::runtime_error {
    int code;
    const char *codecCode;
    SQLiteFailure(int code, const char *message, const char *codecCode = nullptr)
        : std::runtime_error(message), code(code), codecCode(codecCode) {}
};

struct StatementPlan {
    bool ddl = false;
    bool mutation = false;
    bool insert = false;
    bool rowidTable = false;
    bool virtualTable = false;
    bool setsBusyTimeout = false;
    bool insertedRow = false;
    int64_t insertedRowid = 0;
    std::string schema;
    std::string table;
};

struct ObserverProgram {
    std::string schema, table, trigger, sql, objectUUID, captureFingerprint;
    uint32_t op = 0;
};

struct SqlCompileAction {
    int action;
    std::optional<std::string> first, second, schema, origin;
};

struct Work {
    Action action;
    std::unique_ptr<Connection> opening;
    Connection *connection = nullptr;
    napi_ref handle = nullptr;
    napi_async_work async = nullptr;
    napi_deferred promise = nullptr;
    uint64_t token = 0;
    Reservation *reservation = nullptr;
    Handoff *handoff = nullptr;
    Lease *lease = nullptr;
    bool quarantine = false;
    Snapshot snapshot;
    int64_t commitDeadline = 0;
    int64_t operationDeadline = 0;
    bool deadlineExpired = false;
    std::atomic<bool> interrupted{false};
    std::atomic<bool> progressed{false};
    std::atomic<int> nativeStage{0}; // Queued, running, finished. A late request cannot cancel settled native work.
    std::string input;
    std::vector<Value> bindings;
    std::vector<ObserverProgram> observerPrograms;
    std::vector<SqlCompileAction> compileActions;
    std::vector<std::optional<std::string>> parameterNames;
    bool statementReadonly = false;
    int64_t schemaVersion = 0;
    bool compileAllocationFailed = false;
    int flags = 0;
    int busyTimeout = 0;
    int code = SQLITE_OK;
    std::string error;
    std::string codecCode;
    std::vector<std::string> columns;
    std::vector<std::vector<Value>> rows;
    uint64_t maxRows = 0;
    uint64_t maxBytes = 0;
    uint64_t materializedBytes = 0;
    int64_t totalChanges = 0;
    int64_t changes = 0;
    std::optional<int64_t> lastInsertRowid;
    StatementPlan plan;
    bool stateVerified = false;
    bool autocommit = true;
    int transactionState = SQLITE_TXN_NONE;
    bool interruptedAtSettlement = false;
    bool busyCancelled = false;
};

const napi_type_tag connectionTag = { 0x9e227602cc904fd5ULL, 0xb94bb570eeb968a1ULL };
const napi_type_tag reservationTag = { 0x6c19184130234154ULL, 0xa099fed119b3ec3aULL };
const napi_type_tag handoffTag = { 0xa9167f8ed86a4dbaULL, 0x98acb0cd93564022ULL };
const napi_type_tag leaseTag = { 0xb4e65d211cb740e0ULL, 0xa51f8a9362946e12ULL };
const napi_type_tag viewTag = { 0x8c6874dac95946adULL, 0xbebf1d798f3742d1ULL };

void check(napi_status status) {
    if (status != napi_ok) throw std::runtime_error("Node-API bridge operation failed");
}

std::shared_ptr<Registry> registryFor(napi_env env) {
    void *data = nullptr;
    check(napi_get_instance_data(env, &data));
    if (!data) throw std::runtime_error("SQLite native authority is unavailable");
    return *static_cast<std::shared_ptr<Registry> *>(data);
}

void disposeRegistry(napi_env, void *data, void *) {
    delete static_cast<std::shared_ptr<Registry> *>(data);
}

napi_value string(napi_env env, const std::string &input) {
    napi_value value;
    check(napi_create_string_utf8(env, input.data(), input.size(), &value));
    return value;
}

std::string readString(napi_env env, napi_value value) {
    size_t units;
    check(napi_get_value_string_utf16(env, value, nullptr, 0, &units));
    std::vector<char16_t> characters(units + 1);
    check(napi_get_value_string_utf16(env, value, characters.data(), characters.size(), &units));
    for (size_t index = 0; index < units; ++index) {
        const auto character = characters[index];
        if (character >= 0xdc00 && character <= 0xdfff) throw BridgeError("VALUE_ENCODE_FAILED", "SQLite text contains an unpaired surrogate");
        if (character < 0xd800 || character > 0xdbff) continue;
        if (++index >= units || characters[index] < 0xdc00 || characters[index] > 0xdfff) {
            throw BridgeError("VALUE_ENCODE_FAILED", "SQLite text contains an unpaired surrogate");
        }
    }
    size_t length;
    check(napi_get_value_string_utf8(env, value, nullptr, 0, &length));
    std::string input(length + 1, '\0');
    check(napi_get_value_string_utf8(env, value, input.data(), input.size(), &length));
    input.resize(length);
    return input;
}

napi_value integer(napi_env env, int64_t input) {
    napi_value value;
    check(napi_create_bigint_int64(env, input, &value));
    return value;
}

uint64_t readToken(napi_env env, napi_value input) {
    uint64_t token;
    bool exact;
    check(napi_get_value_bigint_uint64(env, input, &token, &exact));
    if (!exact || token == 0) throw std::invalid_argument("invalid SQLite operation token");
    return token;
}

Value readValue(napi_env env, napi_value input) {
    bool buffer;
    check(napi_is_buffer(env, input, &buffer));
    if (buffer) {
        void *data;
        size_t size;
        check(napi_get_buffer_info(env, input, &data, &size));
        if (size == 0) return Bytes{};
        const auto *bytes = static_cast<const unsigned char *>(data);
        return Bytes(bytes, bytes + size);
    }

    napi_valuetype type;
    check(napi_typeof(env, input, &type));
    switch (type) {
        case napi_null:
            return nullptr;
        case napi_string:
            return readString(env, input);
        case napi_bigint: {
            int64_t value;
            bool exact;
            check(napi_get_value_bigint_int64(env, input, &value, &exact));
            if (!exact) throw std::range_error("SQLite INTEGER is outside the signed 64-bit range");
            return value;
        }
        case napi_number: {
            double value;
            check(napi_get_value_double(env, input, &value));
            if (!std::isfinite(value)) throw std::range_error("SQLite REAL must be finite");
            return value;
        }
        default:
            throw std::invalid_argument("unsupported SQLite foundation binding");
    }
}

int bindValue(sqlite3_stmt *stmt, int slot, const Value &input) {
    if (const auto *value = std::get_if<int64_t>(&input)) return sqlite3_bind_int64(stmt, slot, *value);
    if (const auto *value = std::get_if<double>(&input)) return sqlite3_bind_double(stmt, slot, *value);
    if (const auto *value = std::get_if<std::string>(&input)) {
        return sqlite3_bind_text64(stmt, slot, value->data(), value->size(), SQLITE_TRANSIENT, SQLITE_UTF8);
    }
    if (const auto *value = std::get_if<Bytes>(&input)) {
        static const unsigned char empty = 0;
        const void *bytes = value->empty() ? &empty : value->data();
        return sqlite3_bind_blob64(stmt, slot, bytes, value->size(), SQLITE_TRANSIENT);
    }
    return sqlite3_bind_null(stmt, slot);
}

Value readColumn(sqlite3_stmt *stmt, int column) {
    switch (sqlite3_column_type(stmt, column)) {
        case SQLITE_INTEGER:
            return static_cast<int64_t>(sqlite3_column_int64(stmt, column));
        case SQLITE_FLOAT:
            return sqlite3_column_double(stmt, column);
        case SQLITE_TEXT: {
            sqlite3_uint64 bytes;
            if (monsqlize_sqlite_text_size(stmt, column, &bytes) != SQLITE_OK) {
                throw SQLiteFailure(SQLITE_MISMATCH, "SQLite text has an invalid native encoding", "VALUE_DECODE_FAILED");
            }
            const auto *data = reinterpret_cast<const char *>(sqlite3_column_text(stmt, column));
            const int size = sqlite3_column_bytes(stmt, column);
            if (!data) throw SQLiteFailure(SQLITE_NOMEM, "SQLite could not materialize text");
            if (!monsqlize_valid_utf8(reinterpret_cast<const unsigned char *>(data), static_cast<size_t>(size))) {
                throw SQLiteFailure(SQLITE_MISMATCH, "SQLite text is not valid UTF-8", "VALUE_DECODE_FAILED");
            }
            return data ? std::string(data, size) : std::string();
        }
        case SQLITE_BLOB: {
            const auto *data = static_cast<const unsigned char *>(sqlite3_column_blob(stmt, column));
            if (!data && sqlite3_errcode(sqlite3_db_handle(stmt)) == SQLITE_NOMEM) throw SQLiteFailure(SQLITE_NOMEM, "SQLite could not materialize a blob");
            const int size = sqlite3_column_bytes(stmt, column);
            return size ? Bytes(data, data + size) : Bytes();
        }
        default:
            return nullptr;
    }
}

napi_value writeValue(napi_env env, const Value &input) {
    if (const auto *value = std::get_if<int64_t>(&input)) return integer(env, *value);
    if (const auto *value = std::get_if<std::string>(&input)) return string(env, *value);
    napi_value output;
    if (const auto *value = std::get_if<double>(&input)) {
        check(napi_create_double(env, *value, &output));
    } else if (const auto *value = std::get_if<Bytes>(&input)) {
        static const unsigned char empty = 0;
        check(napi_create_buffer_copy(env, value->size(), value->empty() ? &empty : value->data(), nullptr, &output));
    } else {
        check(napi_get_null(env, &output));
    }
    return output;
}

void recordFailure(Work &work, int code) {
    work.code = code;
    work.error = sqlite3_errmsg(work.connection->db);
    if (const char *codec = monsqlize_codec_error(work.connection->db)) work.codecCode = codec;
}

int64_t epochMilliseconds() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count();
}

bool expired(Work &work) {
    if (work.operationDeadline && epochMilliseconds() >= work.operationDeadline) work.deadlineExpired = true;
    return work.deadlineExpired;
}

int progress(void *data) {
    auto &work = *static_cast<Work *>(data);
    work.progressed.store(true, std::memory_order_relaxed);
    return work.interrupted.load(std::memory_order_relaxed) || expired(work);
}

struct ProgressHandler {
    sqlite3 *db;
    explicit ProgressHandler(Work &work) : db(work.connection->db) {
        sqlite3_progress_handler(db, 1000, progress, &work);
        monsqlize_codec_interrupt(db, progress, &work);
    }
    ~ProgressHandler() {
        monsqlize_codec_interrupt(db, nullptr, nullptr);
        sqlite3_progress_handler(db, 0, nullptr, nullptr);
    }
};

int observeStatement(void *context, int action, const char *first, const char *second, const char *schema, const char *origin) {
    auto &plan = *static_cast<StatementPlan *>(context);
    if (origin) return SQLITE_OK;
    try {
        if (action == SQLITE_PRAGMA && first && second && sqlite3_stricmp(first, "busy_timeout") == 0) plan.setsBusyTimeout = true;
        if ((action >= SQLITE_CREATE_INDEX && action <= SQLITE_CREATE_VIEW)
            || (action >= SQLITE_DROP_INDEX && action <= SQLITE_DROP_VIEW)
            || action == SQLITE_ALTER_TABLE || action == SQLITE_CREATE_VTABLE || action == SQLITE_DROP_VTABLE) plan.ddl = true;
        if ((action == SQLITE_INSERT || action == SQLITE_UPDATE || action == SQLITE_DELETE)
            && first && schema && std::strncmp(first, "sqlite_", 7) != 0) {
            plan.mutation = true;
            // FK actions can have a null origin as well. Keep the actual INSERT target separate from its dependencies.
            if (action == SQLITE_INSERT && !plan.insert) {
                plan.insert = true;
                plan.table = first;
                plan.schema = schema;
            }
        }
        return SQLITE_OK;
    } catch (...) { return SQLITE_DENY; }
}

void observeRow(void *context, sqlite3 *db, int action, const char *schema, const char *table, sqlite3_int64, sqlite3_int64 key) {
    auto &plan = *static_cast<StatementPlan *>(context);
    if (plan.insert && plan.rowidTable && action == SQLITE_INSERT && sqlite3_preupdate_depth(db) == 0
        && schema && table && plan.schema == schema && plan.table == table) {
        plan.insertedRow = true;
        plan.insertedRowid = key;
    }
}

class StatementObservation {
    sqlite3 *db;
public:
    StatementObservation(sqlite3 *db, StatementPlan &plan) : db(db) {
        const int code = sqlite3_set_authorizer(db, observeStatement, &plan);
        if (code != SQLITE_OK) throw SQLiteFailure(code, "SQLite statement observation failed");
    }
    void finishCompile(StatementPlan &plan) {
        sqlite3_set_authorizer(db, nullptr, nullptr);
        if (!plan.insert || plan.ddl) return;
        sqlite3_stmt *raw = nullptr;
        std::string schema = "\"";
        for (const char letter : plan.schema) {
            if (letter == '"') schema.push_back('"');
            schema.push_back(letter);
        }
        schema += "\"";
        const std::string sql = "PRAGMA " + schema + ".table_list";
        int code = sqlite3_prepare_v2(db, sql.c_str(), -1, &raw, nullptr);
        std::unique_ptr<sqlite3_stmt, decltype(&sqlite3_finalize)> statement(raw, sqlite3_finalize);
        if (code != SQLITE_OK) throw SQLiteFailure(code, sqlite3_errmsg(db));
        if (!raw) throw SQLiteFailure(SQLITE_SCHEMA, "SQLite insert target could not be verified");
        bool found = false;
        while ((code = sqlite3_step(raw)) == SQLITE_ROW) {
            const auto *table = reinterpret_cast<const char *>(sqlite3_column_text(raw, 1));
            if (!table || plan.table != table) continue;
            const auto *type = reinterpret_cast<const char *>(sqlite3_column_text(raw, 2));
            plan.virtualTable = type && std::strcmp(type, "virtual") == 0;
            plan.rowidTable = sqlite3_column_int(raw, 4) == 0 && type &&
                (std::strcmp(type, "table") == 0 || plan.virtualTable);
            found = true;
            break;
        }
        if (!found) throw SQLiteFailure(code == SQLITE_DONE ? SQLITE_SCHEMA : code, "SQLite insert target could not be verified");
        sqlite3_preupdate_hook(db, observeRow, &plan);
    }
    ~StatementObservation() {
        sqlite3_set_authorizer(db, nullptr, nullptr);
        sqlite3_preupdate_hook(db, nullptr, nullptr);
    }
};

Value readPragma(sqlite3 *db, const char *sql);

class OperationBusyHandler {
    Work &work;
    int originalTimeout = 0;
    bool installed = false;
    std::chrono::steady_clock::time_point waitingSince;

    static int retry(void *context, int count) {
        auto &handler = *static_cast<OperationBusyHandler *>(context);
        auto &work = handler.work;
        if (work.interrupted.load(std::memory_order_relaxed)) { work.busyCancelled = true; return 0; }
        if (expired(work)) return 0;
        const auto now = std::chrono::steady_clock::now();
        if (count == 0) handler.waitingSince = now;
        const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(now - handler.waitingSince).count();
        int64_t remaining = handler.originalTimeout - elapsed;
        if (work.operationDeadline) remaining = std::min(remaining, work.operationDeadline - epochMilliseconds());
        if (remaining <= 0) return 0;
        sqlite3_sleep(static_cast<int>(std::min<int64_t>(5, remaining)));
        if (work.interrupted.load(std::memory_order_relaxed)) { work.busyCancelled = true; return 0; }
        return !expired(work);
    }
public:
    explicit OperationBusyHandler(Work &work) : work(work) {
        if (!work.operationDeadline) return;
        const auto timeout = std::get<int64_t>(readPragma(work.connection->db, "PRAGMA busy_timeout"));
        if (timeout < 0 || timeout > 0x7fffffff) throw SQLiteFailure(SQLITE_MISUSE, "SQLite busy timeout could not be verified");
        originalTimeout = static_cast<int>(timeout);
        const int code = sqlite3_busy_handler(work.connection->db, retry, this);
        if (code != SQLITE_OK) throw SQLiteFailure(code, "SQLite busy handler could not be established");
        installed = true;
    }
    ~OperationBusyHandler() {
        if (installed && !work.plan.setsBusyTimeout) sqlite3_busy_timeout(work.connection->db, originalTimeout);
    }
};

void executeStatement(Work &work) {
    sqlite3 *db = work.connection->db;
    if (work.interrupted.load(std::memory_order_relaxed) || expired(work)) {
        work.code = SQLITE_INTERRUPT;
        work.error = sqlite3_errstr(SQLITE_INTERRUPT);
        return;
    }
    // Some SQLite PRAGMA statements apply changes during prepare.
    sqlite3_uint64 boundaryOffset = 0;
    if (monsqlize_sqlite_single_sql(work.input.c_str(), work.input.size(), &boundaryOffset) != MSQ_SQL_ONE_CANDIDATE) {
        throw std::invalid_argument("expected one SQLite statement");
    }
    ProgressHandler progressHandler(work);
    OperationBusyHandler busyHandler(work);
    if (monsqlize_sqlite_pragma_sql(work.input.c_str(), work.input.size())) {
        sqlite3_stmt *syntaxRaw = nullptr;
        const char *syntaxTail = nullptr;
        const int syntaxCode = monsqlize_sqlite_prepare_pragma_syntax(db, work.input.c_str(), work.input.size(), &syntaxRaw, &syntaxTail);
        std::unique_ptr<sqlite3_stmt, decltype(&sqlite3_finalize)> syntax(syntaxRaw, sqlite3_finalize);
        if (syntaxCode != SQLITE_OK) return recordFailure(work, syntaxCode);
        if (!syntax || !syntaxTail) throw std::invalid_argument("expected one SQLite statement");
        const auto syntaxTailBytes = work.input.size() - static_cast<size_t>(syntaxTail - work.input.c_str());
        if (!monsqlize_sqlite_trivia_sql(syntaxTail, syntaxTailBytes, &boundaryOffset)) {
            throw std::invalid_argument("expected one SQLite statement");
        }
        if (static_cast<size_t>(sqlite3_bind_parameter_count(syntaxRaw)) != work.bindings.size()) {
            throw std::invalid_argument("SQLite binding count does not match the statement");
        }
        const int syntaxFinalized = sqlite3_finalize(syntax.release());
        if (syntaxFinalized != SQLITE_OK) return recordFailure(work, syntaxFinalized);
    }
    if (work.interrupted.load(std::memory_order_relaxed) || expired(work)) {
        return recordFailure(work, SQLITE_INTERRUPT);
    }
    StatementObservation observation(db, work.plan);
    sqlite3_stmt *raw = nullptr;
    const char *tail = nullptr;
    const int prepared = sqlite3_prepare_v3(db, work.input.c_str(), -1, 0, &raw, &tail);
    std::unique_ptr<sqlite3_stmt, decltype(&sqlite3_finalize)> stmt(raw, sqlite3_finalize);
    if (prepared != SQLITE_OK) return recordFailure(work, prepared);
    if (!stmt || !tail) throw std::invalid_argument("expected one SQLite statement");
    const auto tailBytes = work.input.size() - static_cast<size_t>(tail - work.input.c_str());
    if (!monsqlize_sqlite_trivia_sql(tail, tailBytes, &boundaryOffset)) {
        throw std::invalid_argument("expected one SQLite statement");
    }
    observation.finishCompile(work.plan);

    const auto slots = static_cast<size_t>(sqlite3_bind_parameter_count(raw));
    if (slots != work.bindings.size()) throw std::invalid_argument("SQLite binding count does not match the statement");
    for (size_t i = 0; i < slots; ++i) {
        int code = bindValue(raw, static_cast<int>(i) + 1, work.bindings[i]);
        if (code != SQLITE_OK) return recordFailure(work, code);
    }

    const int64_t before = sqlite3_total_changes64(db);
    int step = sqlite3_step(raw);
    if (step != SQLITE_ROW && step != SQLITE_DONE) return recordFailure(work, step);
    // Column names may change when SQLite automatically recompiles a statement.
    const int count = sqlite3_column_count(raw);
    for (int i = 0; i < count; ++i) {
        const char *name = sqlite3_column_name(raw, i);
        if (!name) return recordFailure(work, SQLITE_NOMEM);
        if (!monsqlize_valid_utf8(reinterpret_cast<const unsigned char *>(name), std::strlen(name))) {
            work.codecCode = "VALUE_DECODE_FAILED";
            throw SQLiteFailure(SQLITE_MISMATCH, "SQLite column name is not valid UTF-8");
        }
        work.columns.emplace_back(name);
    }
    while (step == SQLITE_ROW) {
        if (work.maxRows && work.rows.size() >= work.maxRows) {
            work.codecCode = "RESOURCE_LIMIT";
            throw SQLiteFailure(SQLITE_TOOBIG, "SQLite result exceeds the row budget");
        }
        // Measure SQLite's cells before copying any part of this row into the result vector.
        uint64_t bytes = 0;
        for (int i = 0; i < count; ++i) {
            const int type = sqlite3_column_type(raw, i);
            if (type == SQLITE_TEXT) {
                sqlite3_uint64 size;
                if (monsqlize_sqlite_text_size(raw, i, &size) != SQLITE_OK) {
                    throw SQLiteFailure(SQLITE_MISMATCH, "SQLite text has an invalid native encoding", "VALUE_DECODE_FAILED");
                }
                bytes += size;
            } else if (type == SQLITE_BLOB) {
                const int size = sqlite3_column_bytes(raw, i);
                if (size == 0 && sqlite3_errcode(db) == SQLITE_NOMEM) throw SQLiteFailure(SQLITE_NOMEM, "SQLite could not measure a result cell");
                bytes += static_cast<uint64_t>(size);
            } else bytes += type == SQLITE_NULL ? 1 : 8;
        }
        if (work.maxBytes && bytes > work.maxBytes - work.materializedBytes) {
            work.codecCode = "RESOURCE_LIMIT";
            throw SQLiteFailure(SQLITE_TOOBIG, "SQLite result exceeds the byte budget");
        }
        std::vector<Value> row;
        for (int i = 0; i < count; ++i) row.emplace_back(readColumn(raw, i));
        work.rows.push_back(std::move(row));
        work.materializedBytes += bytes;
        step = sqlite3_step(raw);
    }
    if (step != SQLITE_DONE) return recordFailure(work, step);
    work.totalChanges = sqlite3_total_changes64(db) - before;
    if (work.plan.mutation && !work.plan.ddl) work.changes = sqlite3_changes64(db);
    if (work.changes > 0 && work.plan.insertedRow) work.lastInsertRowid = work.plan.insertedRowid;
    else if (work.changes > 0 && work.plan.insert && work.plan.virtualTable && work.plan.rowidTable) {
        work.lastInsertRowid = sqlite3_last_insert_rowid(db);
    }
}

/* Compile-time evidence only. The SDK policy owner must interpret every action;
   an origin name and sqlite3_stmt_readonly are never authorization proofs. */
int inspectSqlAction(void *context,int action,const char *first,const char *second,const char *schema,const char *origin) {
    auto &work = *static_cast<Work *>(context);
    try {
        if (work.interrupted.load(std::memory_order_relaxed) || expired(work)) return SQLITE_DENY;
        const auto text = [](const char *value) -> std::optional<std::string> {
            return value ? std::optional<std::string>(value) : std::nullopt;
        };
        work.compileActions.push_back({ action, text(first), text(second), text(schema), text(origin) });
        bool forbidden = action == SQLITE_ATTACH || action == SQLITE_DETACH || action == SQLITE_TRANSACTION || action == SQLITE_SAVEPOINT;
        if (action == SQLITE_PRAGMA) {
            const char *safe[] = { "table_info", "table_xinfo", "index_list", "index_info", "foreign_key_list", "compile_options" };
            bool registered = false;
            for (const auto *name : safe) if (first && sqlite3_stricmp(first, name) == 0) registered = true;
            forbidden = !registered || (first && sqlite3_stricmp(first, "compile_options") == 0 && second);
        }
        if (action == SQLITE_FUNCTION && second &&
            (sqlite3_stricmp(second, "load_extension") == 0 || sqlite3_stricmp(second, "readfile") == 0 || sqlite3_stricmp(second, "writefile") == 0)) forbidden = true;
        if (forbidden) { work.codecCode = "SQL_OPERATION_FORBIDDEN"; return SQLITE_DENY; }
        return SQLITE_OK;
    } catch (...) {
        work.compileAllocationFailed = true;
        return SQLITE_DENY;
    }
}

void inspectSql(Work &work) {
    auto *db = work.connection->db;
    if (work.interrupted.load(std::memory_order_relaxed) || expired(work)) {
        work.code = SQLITE_INTERRUPT; work.error = sqlite3_errstr(SQLITE_INTERRUPT); return;
    }
    // The authorizer rejects prepare-time controls before they can take effect.
    // Use the actual parser's tail, not sqlite3_complete, for this no-step path.
    ProgressHandler progressHandler(work);
    OperationBusyHandler busyHandler(work);
    work.schemaVersion = std::get<int64_t>(readPragma(db, "PRAGMA main.schema_version"));
    const int installed = sqlite3_set_authorizer(db, inspectSqlAction, &work);
    if (installed != SQLITE_OK) return recordFailure(work, installed);
    struct ResetAuthorizer {
        sqlite3 *db;
        ~ResetAuthorizer() { sqlite3_set_authorizer(db, nullptr, nullptr); }
    } reset{db};
    sqlite3_stmt *raw = nullptr;
    const char *tail = nullptr;
    const int prepared = sqlite3_prepare_v3(db, work.input.c_str(), -1, 0, &raw, &tail);
    std::unique_ptr<sqlite3_stmt, decltype(&sqlite3_finalize)> statement(raw, sqlite3_finalize);
    if (prepared != SQLITE_OK) {
        if (work.compileAllocationFailed) return recordFailure(work, SQLITE_NOMEM);
        if (work.interrupted.load(std::memory_order_relaxed) || expired(work)) return recordFailure(work, SQLITE_INTERRUPT);
        return recordFailure(work, prepared);
    }
    if (!statement || !tail) throw std::invalid_argument("expected one SQLite statement");
    sqlite3_uint64 boundaryOffset = 0;
    const auto tailBytes = work.input.size() - static_cast<size_t>(tail - work.input.c_str());
    if (!monsqlize_sqlite_trivia_sql(tail, tailBytes, &boundaryOffset)) {
        throw std::invalid_argument("expected one SQLite statement");
    }
    work.statementReadonly = sqlite3_stmt_readonly(raw) != 0;
    for (int index = 0; index < sqlite3_column_count(raw); ++index) {
        const auto *name = sqlite3_column_name(raw, index);
        if (!name) throw SQLiteFailure(SQLITE_NOMEM, "SQLite column metadata is unavailable");
        if (!monsqlize_valid_utf8(reinterpret_cast<const unsigned char *>(name), std::strlen(name))) {
            throw SQLiteFailure(SQLITE_MISMATCH, "SQLite column name is not valid UTF-8", "VALUE_DECODE_FAILED");
        }
        work.columns.emplace_back(name);
    }
    for (int index = 1; index <= sqlite3_bind_parameter_count(raw); ++index) {
        const auto *name = sqlite3_bind_parameter_name(raw, index);
        work.parameterNames.push_back(name ? std::optional<std::string>(name) : std::nullopt);
    }
}

struct CommitDeadline {
    sqlite3_vfs *vfs;
    sqlite3_int64 unixMilliseconds;
    Work *work;
};

int rejectExpiredCommit(void *context) {
    const auto &deadline = *static_cast<CommitDeadline *>(context);
    constexpr sqlite3_int64 unixEpochOnJulianClock = 210866760000000LL;
    sqlite3_int64 now;
    if (deadline.vfs->xCurrentTimeInt64(deadline.vfs, &now) != SQLITE_OK) return 1;
    if (now < unixEpochOnJulianClock) return 1;
    const bool expired = now - unixEpochOnJulianClock >= deadline.unixMilliseconds;
    if (expired) deadline.work->deadlineExpired = true;
    return expired;
}

void commitBeforeDeadline(Work &work) {
    sqlite3 *db = work.connection->db;
    if (sqlite3_txn_state(db, "main") != SQLITE_TXN_WRITE) {
        work.code = SQLITE_MISUSE;
        work.error = "SQLite commit deadline requires an active main database write transaction";
        return;
    }
    sqlite3_vfs *vfs = nullptr;
    if (sqlite3_file_control(db, "main", SQLITE_FCNTL_VFS_POINTER, &vfs) != SQLITE_OK ||
        !vfs || vfs->iVersion < 2 || !vfs->xCurrentTimeInt64) {
        work.code = SQLITE_ERROR;
        work.error = "SQLite commit deadline requires a millisecond database clock";
        return;
    }

    // The connection worker owns this commit hook. Its callback only reads the VFS clock.
    work.operationDeadline = work.commitDeadline;
    OperationBusyHandler busyHandler(work);
    CommitDeadline deadline{vfs, work.commitDeadline, &work};
    sqlite3_commit_hook(db, rejectExpiredCommit, &deadline);
    const int code = sqlite3_exec(db, "COMMIT", nullptr, nullptr, nullptr);
    sqlite3_commit_hook(db, nullptr, nullptr);
    if (code != SQLITE_OK) recordFailure(work, code);
}

Value readPragma(sqlite3 *db, const char *sql) {
    sqlite3_stmt *raw = nullptr;
    const int prepared = sqlite3_prepare_v2(db, sql, -1, &raw, nullptr);
    std::unique_ptr<sqlite3_stmt, decltype(&sqlite3_finalize)> statement(raw, sqlite3_finalize);
    if (prepared != SQLITE_OK || !raw || sqlite3_step(raw) != SQLITE_ROW) {
        throw std::runtime_error("SQLite handoff metadata could not be read");
    }
    return readColumn(raw, 0);
}

std::string fileIdentity(sqlite3 *db) {
#ifdef _WIN32
    HANDLE handle = INVALID_HANDLE_VALUE;
    if (sqlite3_file_control(db, "main", SQLITE_FCNTL_WIN32_GET_HANDLE, &handle) != SQLITE_OK
        || handle == INVALID_HANDLE_VALUE) throw std::runtime_error("SQLite file handle identity is unavailable");
    FILE_ID_INFO identity;
    if (!GetFileInformationByHandleEx(handle, FileIdInfo, &identity, sizeof(identity))) {
        throw std::runtime_error("SQLite open file identity could not be verified");
    }
    std::string value = "win32:" + std::to_string(identity.VolumeSerialNumber) + ":";
    constexpr char digits[] = "0123456789abcdef";
    for (const auto byte : identity.FileId.Identifier) {
        value.push_back(digits[byte >> 4]);
        value.push_back(digits[byte & 15]);
    }
    return value;
#else
    (void)db;
    throw std::runtime_error("SQLite open file identity is not yet available for this platform");
#endif
}

void inspectConnection(Work &work) {
    sqlite3 *db = work.connection->db;
    work.snapshot.clean = sqlite3_get_autocommit(db) != 0 && sqlite3_txn_state(db, nullptr) == SQLITE_TXN_NONE
        && sqlite3_next_stmt(db, nullptr) == nullptr;
    work.handoff->clean = false;
    if (!work.snapshot.clean) return;
    const int readonly = sqlite3_db_readonly(db, "main");
    if (readonly < 0) throw std::runtime_error("SQLite main database could not be verified");
    work.snapshot.readonly = readonly != 0;
    const char *filename = sqlite3_db_filename(db, "main");
    work.snapshot.filename = filename ? filename : "";
    auto &connection = *work.connection;
    if (!connection.memoryGeneration && !work.snapshot.filename.empty()) {
        work.snapshot.sourceKind = "file";
        work.snapshot.identity = fileIdentity(db);
    } else {
        work.snapshot.filename.clear();
        work.snapshot.sourceKind = connection.namedMemory ? "named-memory" : "private-memory";
        if (!connection.memoryGeneration) throw std::runtime_error("SQLite memory source has no verified registry identity");
        work.snapshot.identity = "memory:" + connection.registry->authority + ":" + std::to_string(connection.memoryGeneration);
    }
    work.snapshot.journal = std::get<std::string>(readPragma(db, "PRAGMA main.journal_mode"));
    work.snapshot.synchronous = std::get<int64_t>(readPragma(db, "PRAGMA main.synchronous"));
    work.snapshot.foreignKeys = std::get<int64_t>(readPragma(db, "PRAGMA foreign_keys")) != 0;
    work.snapshot.busyTimeout = std::get<int64_t>(readPragma(db, "PRAGMA busy_timeout"));
    work.handoff->readonly = work.snapshot.readonly;
    work.handoff->foreignKeys = work.snapshot.foreignKeys;
    work.handoff->synchronous = work.snapshot.synchronous;
    work.handoff->busyTimeout = work.snapshot.busyTimeout;
    work.handoff->journal = work.snapshot.journal;
    work.handoff->clean = true;
}

class SettlementSnapshot {
    Work &work;
public:
    explicit SettlementSnapshot(Work &work) : work(work) {}
    ~SettlementSnapshot() {
        if ((work.action == Action::Execute || work.action == Action::InspectSql || work.action == Action::CommitBefore) && work.connection->db) {
            work.transactionState = sqlite3_txn_state(work.connection->db, "main");
            work.autocommit = sqlite3_get_autocommit(work.connection->db) != 0;
            work.interruptedAtSettlement = (work.code == SQLITE_INTERRUPT && work.interrupted.load(std::memory_order_relaxed)) || work.busyCancelled;
            work.stateVerified = work.transactionState >= SQLITE_TXN_NONE;
        }
        work.nativeStage.store(2, std::memory_order_release);
    }
};

void runWork(napi_env, void *data) {
    auto &work = *static_cast<Work *>(data);
    auto &connection = *work.connection;
    work.nativeStage.store(1, std::memory_order_release);
    SettlementSnapshot settlement(work);
    try {
        switch (work.action) {
            case Action::Open:
            case Action::OpenNamed: {
                int code = sqlite3_open_v2(work.input.c_str(), &connection.db, work.flags | SQLITE_OPEN_FULLMUTEX, nullptr);
                if (code != SQLITE_OK) return recordFailure(work, code);
                sqlite3_extended_result_codes(connection.db, 1);
                code = monsqlize_register_codec(connection.db);
                if (code != SQLITE_OK) return recordFailure(work, code);
                code = monsqlize_register_observer_functions(connection.db);
                if (code != SQLITE_OK) return recordFailure(work, code);
                code = sqlite3_busy_timeout(connection.db, work.busyTimeout);
                if (code != SQLITE_OK) recordFailure(work, code);
                break;
            }
            case Action::Execute:
                executeStatement(work);
                break;
            case Action::InspectSql:
                inspectSql(work);
                break;
            case Action::CommitBefore:
                commitBeforeDeadline(work);
                break;
            case Action::ObserverActivate: {
                std::vector<MsqProgramSpecV1> programs;
                programs.reserve(work.observerPrograms.size());
                for (const auto &program : work.observerPrograms) {
                    programs.push_back({ program.op, program.schema.c_str(), program.table.c_str(), program.trigger.c_str(),
                        program.sql.c_str(), static_cast<uint32_t>(program.sql.size()), program.objectUUID.c_str(), program.captureFingerprint.c_str() });
                }
                MsqActivateV1 activation = { sizeof(MsqActivateV1), MSQ_OBSERVER_ABI, monsqlize_sqlite_engine_build_hash(),
                    static_cast<uint32_t>(programs.size()), programs.data() };
                const int code = sqlite3_db_config(connection.db, MSQ_DBCONFIG_OBSERVER, MSQ_CTL_ACTIVATE, &activation);
                if (code != SQLITE_OK) recordFailure(work, code);
                break;
            }
            case Action::ObserverRevoke: {
                const int code = sqlite3_db_config(connection.db, MSQ_DBCONFIG_OBSERVER, MSQ_CTL_REVOKE, nullptr);
                if (code != SQLITE_OK) recordFailure(work, code);
                break;
            }
            case Action::LoadExtension: {
                auto *db = connection.db;
                int code = sqlite3_db_config(db, SQLITE_DBCONFIG_ENABLE_LOAD_EXTENSION, 1, nullptr);
                if (code != SQLITE_OK) return recordFailure(work, code);
                char *message = nullptr;
                code = sqlite3_load_extension(db, work.input.c_str(), "sqlite3_extension_init", &message);
                std::unique_ptr<char, decltype(&sqlite3_free)> detail(message, sqlite3_free);
                const int disabled = sqlite3_db_config(db, SQLITE_DBCONFIG_ENABLE_LOAD_EXTENSION, 0, nullptr);
                if (code != SQLITE_OK) {
                    work.code = code;
                    work.error = detail ? detail.get() : sqlite3_errmsg(db);
                } else if (disabled != SQLITE_OK) {
                    recordFailure(work, disabled);
                }
                break;
            }
            case Action::Close: {
                int code = sqlite3_close(connection.db);
                if (code == SQLITE_OK) {
                    connection.db = nullptr;
                    connection.closed.store(true);
                    connection.releaseMemory();
                }
                else recordFailure(work, code);
                break;
            }
            case Action::InspectHandoff:
                inspectConnection(work);
                break;
            case Action::ReleaseLease:
                if (work.lease->owned) {
                    const int code = sqlite3_close(connection.db);
                    if (code == SQLITE_OK) {
                        connection.db = nullptr;
                        connection.closed.store(true);
                        connection.releaseMemory();
                    } else recordFailure(work, code);
                } else if (work.quarantine) {
                    break;
                } else if (!sqlite3_get_autocommit(connection.db) || sqlite3_txn_state(connection.db, nullptr) != SQLITE_TXN_NONE
                    || sqlite3_next_stmt(connection.db, nullptr)) {
                    work.code = SQLITE_MISUSE;
                    work.error = "SQLite borrowed connection is not clean and has been quarantined";
                } else if ((sqlite3_db_readonly(connection.db, "main") != 0) != work.lease->readonly
                    || (std::get<int64_t>(readPragma(connection.db, "PRAGMA foreign_keys")) != 0) != work.lease->foreignKeys
                    || std::get<int64_t>(readPragma(connection.db, "PRAGMA synchronous")) != work.lease->synchronous
                    || std::get<int64_t>(readPragma(connection.db, "PRAGMA busy_timeout")) != work.lease->busyTimeout
                    || std::get<std::string>(readPragma(connection.db, "PRAGMA main.journal_mode")) != work.lease->journal) {
                    work.code = SQLITE_MISUSE;
                    work.error = "SQLite borrowed connection configuration changed and has been quarantined";
                }
                if (work.code == SQLITE_OK && !work.lease->owned && !work.quarantine) {
                    const int code = sqlite3_db_config(connection.db, MSQ_DBCONFIG_OBSERVER, MSQ_CTL_REVOKE, nullptr);
                    if (code != SQLITE_OK) recordFailure(work, code);
                }
                break;
        }
    } catch (const SQLiteFailure &error) {
        work.code = error.code;
        work.error = error.what();
        if (error.codecCode) work.codecCode = error.codecCode;
    } catch (const std::exception &error) {
        work.code = SQLITE_ERROR;
        work.error = error.what();
    }
}

void disposeConnection(napi_env, void *data, void *) {
    delete static_cast<Connection *>(data);
}

void retireHandoff(Handoff &handoff) {
    if (handoff.retired) return;
    auto &connection = *handoff.connection;
    if (connection.active) throw BridgeError("CONNECTION_IN_USE", "SQLite handoff inspection is running");
    if (connection.handoff != &handoff || connection.gate != Gate::Handoff) {
        throw BridgeError("CONNECTION_IN_USE", "SQLite handoff no longer owns the connection");
    }
    connection.handoff = nullptr;
    connection.gate = Gate::Host;
    handoff.retired = true;
}

void disposeHandoff(napi_env env, void *data, void *) {
    auto *handoff = static_cast<Handoff *>(data);
    // Inspection holds a strong reference, so finalization only runs after its actual completion.
    retireHandoff(*handoff);
    {
        const auto registry = handoff->connection->registry;
        std::lock_guard<std::mutex> guard(registry->mutex);
        registry->handoffs.erase(handoff);
    }
    napi_delete_reference(env, handoff->handle);
    delete handoff;
}

void disposeLease(napi_env env, void *data, void *) {
    auto *lease = static_cast<Lease *>(data);
    auto &connection = *lease->connection;
    // Pending reservations and release work hold this object alive. An abandoned lease is never returned as clean.
    if (!lease->retired && connection.lease == lease) {
        connection.lease = nullptr;
        if (lease->owned && connection.db) {
            // Active workers and every statement reservation retain the lease. Finalization is past actual settlement.
            sqlite3_close_v2(connection.db);
            connection.db = nullptr;
            connection.closed.store(true);
            connection.releaseMemory();
            connection.gate = Gate::Closed;
        } else connection.gate = Gate::Quarantined;
    }
    {
        std::lock_guard<std::mutex> guard(connection.registry->mutex);
        connection.registry->leases.erase(lease);
    }
    napi_delete_reference(env, lease->handle);
    delete lease;
}

void disposeView(napi_env env, void *data, void *) {
    auto *view = static_cast<ConnectionView *>(data);
    {
        std::lock_guard<std::mutex> guard(view->connection->registry->mutex);
        view->connection->registry->views.erase(view);
    }
    napi_delete_reference(env, view->lease);
    delete view;
}

void settleReservation(Reservation &reservation) {
    if (reservation.state == ReservationState::Settled) return;
    if (reservation.state == ReservationState::Running) throw std::logic_error("SQLite operation is still running");
    auto &connection = *reservation.connection;
    if (reservation.state == ReservationState::Settling) --connection.settling;
    connection.pending.erase(&reservation);
    if (reservation.action == Action::Close && !connection.closed.load()) connection.closing = false;
    reservation.state = ReservationState::Settled;
}

void disposeReservation(napi_env env, void *data, void *) {
    auto *reservation = static_cast<Reservation *>(data);
    // Running work owns a strong reference to this object, so it cannot finalize before completion.
    settleReservation(*reservation);
    {
        const auto registry = reservation->connection->registry;
        std::lock_guard<std::mutex> guard(registry->mutex);
        registry->operations.erase(reservation);
    }
    napi_delete_reference(env, reservation->handle);
    delete reservation;
}

napi_value resultValue(napi_env env, Work &work) {
    napi_value value;
    if (work.action == Action::Open || work.action == Action::OpenNamed) {
        {
            std::lock_guard<std::mutex> guard(work.opening->registry->mutex);
            work.opening->registry->live.insert(work.opening.get());
        }
        check(napi_create_object(env, &value));
        check(napi_type_tag_object(env, value, &connectionTag));
        check(napi_wrap(env, value, work.opening.get(), disposeConnection, nullptr, nullptr));
        work.opening.release();
        return value;
    }
    if (work.action == Action::InspectHandoff) {
        check(napi_create_object(env, &value));
        napi_value clean;
        check(napi_get_boolean(env, work.snapshot.clean, &clean));
        check(napi_set_named_property(env, value, "clean", clean));
        if (!work.snapshot.clean) return value;
        napi_value readonly, foreignKeys;
        check(napi_get_boolean(env, work.snapshot.readonly, &readonly));
        check(napi_get_boolean(env, work.snapshot.foreignKeys, &foreignKeys));
        check(napi_set_named_property(env, value, "readonly", readonly));
        check(napi_set_named_property(env, value, "foreignKeys", foreignKeys));
        check(napi_set_named_property(env, value, "journalMode", string(env, work.snapshot.journal)));
        check(napi_set_named_property(env, value, "synchronous", integer(env, work.snapshot.synchronous)));
        check(napi_set_named_property(env, value, "busyTimeoutMS", integer(env, work.snapshot.busyTimeout)));
        check(napi_set_named_property(env, value, "filename", string(env, work.snapshot.filename)));
        check(napi_set_named_property(env, value, "identity", string(env, work.snapshot.identity)));
        check(napi_set_named_property(env, value, "sourceKind", string(env, work.snapshot.sourceKind)));
        if (work.connection->namedMemory) {
            check(napi_set_named_property(env, value, "memoryName", string(env, work.connection->memoryName)));
        }
        return value;
    }
    if (work.action == Action::InspectSql) {
        napi_value columns, parameters, actions, readonly;
        check(napi_create_object(env, &value));
        check(napi_create_array_with_length(env, work.columns.size(), &columns));
        for (size_t index = 0; index < work.columns.size(); ++index) check(napi_set_element(env, columns, index, string(env, work.columns[index])));
        check(napi_create_array_with_length(env, work.parameterNames.size(), &parameters));
        const auto optionalText = [env](const std::optional<std::string> &text) {
            napi_value result;
            if (text) return string(env, *text);
            check(napi_get_null(env, &result)); return result;
        };
        for (size_t index = 0; index < work.parameterNames.size(); ++index) check(napi_set_element(env, parameters, index, optionalText(work.parameterNames[index])));
        check(napi_create_array_with_length(env, work.compileActions.size(), &actions));
        for (size_t index = 0; index < work.compileActions.size(); ++index) {
            const auto &action = work.compileActions[index];
            napi_value item, code;
            check(napi_create_object(env, &item)); check(napi_create_int32(env, action.action, &code));
            check(napi_set_named_property(env, item, "action", code));
            check(napi_set_named_property(env, item, "first", optionalText(action.first)));
            check(napi_set_named_property(env, item, "second", optionalText(action.second)));
            check(napi_set_named_property(env, item, "schema", optionalText(action.schema)));
            check(napi_set_named_property(env, item, "origin", optionalText(action.origin)));
            check(napi_set_element(env, actions, index, item));
        }
        check(napi_get_boolean(env, work.statementReadonly, &readonly));
        check(napi_set_named_property(env, value, "columns", columns));
        check(napi_set_named_property(env, value, "parameterNames", parameters));
        check(napi_set_named_property(env, value, "actions", actions));
        check(napi_set_named_property(env, value, "readonly", readonly));
        check(napi_set_named_property(env, value, "schemaVersion", integer(env, work.schemaVersion)));
        return value;
    }
    if (work.action != Action::Execute) {
        check(napi_get_undefined(env, &value));
        return value;
    }
    napi_value columns, rows;
    check(napi_create_object(env, &value));
    check(napi_create_array_with_length(env, work.columns.size(), &columns));
    check(napi_create_array_with_length(env, work.rows.size(), &rows));
    for (size_t i = 0; i < work.columns.size(); ++i) {
        check(napi_set_element(env, columns, i, string(env, work.columns[i])));
    }
    for (size_t i = 0; i < work.rows.size(); ++i) {
        const auto &cells = work.rows[i];
        napi_value row;
        check(napi_create_array_with_length(env, cells.size(), &row));
        for (size_t j = 0; j < cells.size(); ++j) check(napi_set_element(env, row, j, writeValue(env, cells[j])));
        check(napi_set_element(env, rows, i, row));
    }
    check(napi_set_named_property(env, value, "columns", columns));
    check(napi_set_named_property(env, value, "rows", rows));
    check(napi_set_named_property(env, value, "totalChanges", integer(env, work.totalChanges)));
    check(napi_set_named_property(env, value, "changes", integer(env, work.changes)));
    check(napi_set_named_property(env, value, "lastInsertRowid", writeValue(env,
        work.lastInsertRowid ? Value(*work.lastInsertRowid) : Value(nullptr))));
    napi_value nativeState, autocommit, transactionState;
    check(napi_create_object(env, &nativeState));
    check(napi_get_boolean(env, work.autocommit, &autocommit));
    check(napi_create_int32(env, work.transactionState, &transactionState));
    check(napi_set_named_property(env, nativeState, "autocommit", autocommit));
    check(napi_set_named_property(env, nativeState, "transactionState", transactionState));
    check(napi_set_named_property(env, value, "nativeState", nativeState));
    return value;
}

void reject(napi_env env, Work &work, const char *message) {
    napi_value error;
    bool pending = false;
    napi_is_exception_pending(env, &pending);
    if (pending) {
        if (napi_get_and_clear_last_exception(env, &error) != napi_ok) return;
    } else {
        napi_value description;
        if (napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &description) != napi_ok ||
            napi_create_error(env, nullptr, description, &error) != napi_ok) return;
    }
    napi_value code, extended;
    if (napi_create_int32(env, work.code & 0xff, &code) == napi_ok) napi_set_named_property(env, error, "code", code);
    if (napi_create_int32(env, work.code, &extended) == napi_ok) napi_set_named_property(env, error, "extendedCode", extended);
    if (!work.codecCode.empty()) napi_set_named_property(env, error, "codecCode", string(env, work.codecCode));
    if (work.stateVerified) {
        napi_value nativeState, autocommit, transactionState, succeeded, deadlineExpired, interrupted;
        if (napi_create_object(env, &nativeState) == napi_ok && napi_get_boolean(env, work.autocommit, &autocommit) == napi_ok
            && napi_create_int32(env, work.transactionState, &transactionState) == napi_ok
            && napi_get_boolean(env, work.code == SQLITE_OK, &succeeded) == napi_ok) {
            napi_set_named_property(env, nativeState, "autocommit", autocommit);
            napi_set_named_property(env, nativeState, "transactionState", transactionState);
            napi_set_named_property(env, nativeState, "succeeded", succeeded);
            if (napi_get_boolean(env, work.deadlineExpired, &deadlineExpired) == napi_ok) {
                napi_set_named_property(env, nativeState, "deadlineExpired", deadlineExpired);
            }
            if (napi_get_boolean(env, work.interruptedAtSettlement, &interrupted) == napi_ok) {
                napi_set_named_property(env, nativeState, "interrupted", interrupted);
            }
            napi_set_named_property(env, error, "nativeState", nativeState);
        }
    }
    napi_reject_deferred(env, work.promise, error);
}

void complete(napi_env env, napi_status status, void *data) {
    std::unique_ptr<Work> work(static_cast<Work *>(data));
    work->connection->active = nullptr;
    if (work->action == Action::ReleaseLease) {
        work->lease->retired = true;
        work->connection->lease = nullptr;
        work->connection->gate = work->connection->closed.load() ? Gate::Closed
            : (status != napi_ok || work->code != SQLITE_OK || work->quarantine ? Gate::Quarantined : Gate::Host);
    }
    if (work->reservation) {
        work->reservation->state = ReservationState::Settling;
        ++work->connection->settling;
    }
    try {
        if (status != napi_ok) throw std::runtime_error("SQLite async work did not complete");
        if (work->code == SQLITE_OK) check(napi_resolve_deferred(env, work->promise, resultValue(env, *work)));
        else reject(env, *work, work->error.c_str());
    } catch (const std::exception &error) {
        reject(env, *work, error.what());
    }
    if (work->handle) napi_delete_reference(env, work->handle);
    napi_delete_async_work(env, work->async);
}

napi_value queue(napi_env env, std::unique_ptr<Work> work, napi_value handle = nullptr) {
    Connection &connection = *work->connection;
    if (connection.active) throw std::logic_error("SQLite connection already has native work");
    napi_value promise;
    check(napi_create_promise(env, &work->promise, &promise));
    try {
        if (handle) check(napi_create_reference(env, handle, 1, &work->handle));
        napi_value name = string(env, "monsqlize:sqlite");
        check(napi_create_async_work(env, nullptr, name, runWork, complete, work.get(), &work->async));
        check(napi_queue_async_work(env, work->async));
    } catch (const std::exception &error) {
        if (work->handle) napi_delete_reference(env, work->handle);
        if (work->async) napi_delete_async_work(env, work->async);
        work->code = SQLITE_ERROR;
        reject(env, *work, error.what());
        return promise;
    }
    connection.active = work.release();
    if (connection.active->reservation) connection.active->reservation->state = ReservationState::Running;
    return promise;
}

Connection *readConnection(napi_env env, napi_value value) {
    bool matches = false;
    void *control = nullptr;
    if (napi_check_object_type_tag(env, value, &viewTag, &matches) == napi_ok && matches) {
        if (napi_unwrap(env, value, &control) != napi_ok || !control) throw std::invalid_argument("invalid SQLite reserved connection");
        const auto registry = registryFor(env);
        std::lock_guard<std::mutex> guard(registry->mutex);
        if (registry->views.find(control) == registry->views.end()) throw std::invalid_argument("SQLite reserved connection belongs to another authority");
        return static_cast<ConnectionView *>(control)->connection;
    }
    if (napi_check_object_type_tag(env, value, &connectionTag, &matches) != napi_ok || !matches ||
        napi_unwrap(env, value, &control) != napi_ok || !control) {
        throw std::invalid_argument("invalid SQLite native connection");
    }
    // A matching tag from another native module is insufficient. Validate ownership before dereferencing.
    const auto registry = registryFor(env);
    std::lock_guard<std::mutex> guard(registry->mutex);
    if (registry->live.find(control) == registry->live.end()) {
        throw std::invalid_argument("SQLite native connection belongs to another authority");
    }
    return static_cast<Connection *>(control);
}

bool hasTag(napi_env env, napi_value value, const napi_type_tag &tag) {
    bool matches = false;
    return napi_check_object_type_tag(env, value, &tag, &matches) == napi_ok && matches;
}

Reservation *readReservation(napi_env env, napi_value value) {
    void *control = nullptr;
    if (!hasTag(env, value, reservationTag) || napi_unwrap(env, value, &control) != napi_ok || !control) {
        throw std::invalid_argument("invalid SQLite operation reservation");
    }
    const auto registry = registryFor(env);
    std::lock_guard<std::mutex> guard(registry->mutex);
    if (registry->operations.find(control) == registry->operations.end()) {
        throw std::invalid_argument("SQLite operation belongs to another authority");
    }
    return static_cast<Reservation *>(control);
}

Handoff *readHandoff(napi_env env, napi_value value) {
    void *control = nullptr;
    if (!hasTag(env, value, handoffTag) || napi_unwrap(env, value, &control) != napi_ok || !control) {
        throw std::invalid_argument("invalid SQLite handoff ticket");
    }
    const auto registry = registryFor(env);
    std::lock_guard<std::mutex> guard(registry->mutex);
    if (registry->handoffs.find(control) == registry->handoffs.end()) {
        throw std::invalid_argument("SQLite handoff belongs to another authority");
    }
    return static_cast<Handoff *>(control);
}

Lease *readLease(napi_env env, napi_value value) {
    void *control = nullptr;
    if (!hasTag(env, value, leaseTag) || napi_unwrap(env, value, &control) != napi_ok || !control) {
        throw std::invalid_argument("invalid SQLite runtime lease");
    }
    const auto registry = registryFor(env);
    std::lock_guard<std::mutex> guard(registry->mutex);
    if (registry->leases.find(control) == registry->leases.end()) {
        throw std::invalid_argument("SQLite lease belongs to another authority");
    }
    return static_cast<Lease *>(control);
}

void requireLease(Lease &lease, bool allowDrain = false) {
    auto &connection = *lease.connection;
    if (lease.retired || connection.lease != &lease ||
        (connection.gate != Gate::Runtime && !(allowDrain && connection.gate == Gate::Draining))) {
        throw BridgeError("CONNECTION_IN_USE", "SQLite runtime lease is no longer admitting work");
    }
}

napi_value leaseView(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value input, value;
    check(napi_get_cb_info(env, info, &count, &input, nullptr, nullptr));
    if (count != 1) throw std::invalid_argument("missing SQLite runtime lease");
    auto &lease = *readLease(env, input);
    requireLease(lease);
    auto view = std::make_unique<ConnectionView>();
    view->connection = lease.connection;
    check(napi_create_object(env, &value));
    check(napi_type_tag_object(env, value, &viewTag));
    check(napi_create_reference(env, input, 1, &view->lease));
    try {
        {
            std::lock_guard<std::mutex> guard(lease.connection->registry->mutex);
            lease.connection->registry->views.insert(view.get());
        }
        check(napi_wrap(env, value, view.get(), disposeView, nullptr, nullptr));
    } catch (...) {
        {
            std::lock_guard<std::mutex> guard(lease.connection->registry->mutex);
            lease.connection->registry->views.erase(view.get());
        }
        napi_delete_reference(env, view->lease);
        throw;
    }
    view.release();
    return value;
}

napi_value beginHandoff(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value input, value;
    check(napi_get_cb_info(env, info, &count, &input, nullptr, nullptr));
    if (count != 1) throw BridgeError("CONNECTION_FAILED", "missing SQLite native connection");
    Connection *connection;
    try { connection = readConnection(env, input); }
    catch (const std::exception &) { throw BridgeError("CONNECTION_FAILED", "SQLite native connection could not be verified"); }
    if (connection->closed.load()) throw BridgeError("CONNECTION_FAILED", "SQLite native connection is closed");
    if (connection->gate != Gate::Host || connection->active || !connection->pending.empty() || connection->settling || connection->closing) {
        throw BridgeError("CONNECTION_IN_USE", "SQLite native connection is in use");
    }
    auto handoff = std::make_unique<Handoff>();
    handoff->connection = connection;
    check(napi_create_object(env, &value));
    check(napi_type_tag_object(env, value, &handoffTag));
    check(napi_create_reference(env, input, 1, &handoff->handle));
    try {
        {
            std::lock_guard<std::mutex> guard(connection->registry->mutex);
            connection->registry->handoffs.insert(handoff.get());
        }
        check(napi_wrap(env, value, handoff.get(), disposeHandoff, nullptr, nullptr));
    } catch (...) {
        {
            std::lock_guard<std::mutex> guard(connection->registry->mutex);
            connection->registry->handoffs.erase(handoff.get());
        }
        napi_delete_reference(env, handoff->handle);
        throw;
    }
    connection->gate = Gate::Handoff;
    connection->handoff = handoff.release();
    return value;
}

napi_value abortHandoff(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value input, value;
    check(napi_get_cb_info(env, info, &count, &input, nullptr, nullptr));
    if (count != 1) throw std::invalid_argument("missing SQLite handoff ticket");
    retireHandoff(*readHandoff(env, input));
    check(napi_get_undefined(env, &value));
    return value;
}

napi_value acceptHandoff(napi_env env, napi_callback_info info) {
    size_t count = 2;
    napi_value args[2], value, connectionValue;
    check(napi_get_cb_info(env, info, &count, args, nullptr, nullptr));
    if (count != 2) throw std::invalid_argument("expected a SQLite handoff ticket and ownership");
    auto &handoff = *readHandoff(env, args[0]);
    auto &connection = *handoff.connection;
    if (handoff.retired || connection.handoff != &handoff || connection.gate != Gate::Handoff || connection.active) {
        throw BridgeError("CONNECTION_IN_USE", "SQLite handoff no longer owns an idle connection");
    }
    if (!handoff.clean) throw BridgeError("CONNECTION_FAILED", "SQLite handoff has no verified clean snapshot");
    const auto ownership = readString(env, args[1]);
    if (ownership != "owned" && ownership != "borrowed") throw std::invalid_argument("invalid SQLite lease ownership");
    auto lease = std::make_unique<Lease>();
    lease->connection = &connection;
    lease->owned = ownership == "owned";
    lease->readonly = handoff.readonly;
    lease->foreignKeys = handoff.foreignKeys;
    lease->synchronous = handoff.synchronous;
    lease->busyTimeout = handoff.busyTimeout;
    lease->journal = handoff.journal;
    check(napi_get_reference_value(env, handoff.handle, &connectionValue));
    check(napi_create_object(env, &value));
    check(napi_type_tag_object(env, value, &leaseTag));
    check(napi_create_reference(env, connectionValue, 1, &lease->handle));
    try {
        {
            std::lock_guard<std::mutex> guard(connection.registry->mutex);
            connection.registry->leases.insert(lease.get());
        }
        check(napi_wrap(env, value, lease.get(), disposeLease, nullptr, nullptr));
    } catch (...) {
        {
            std::lock_guard<std::mutex> guard(connection.registry->mutex);
            connection.registry->leases.erase(lease.get());
        }
        napi_delete_reference(env, lease->handle);
        throw;
    }
    handoff.retired = true;
    connection.handoff = nullptr;
    connection.lease = lease.release();
    connection.gate = Gate::Runtime;
    return value;
}

napi_value beginDrain(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value input, value;
    check(napi_get_cb_info(env, info, &count, &input, nullptr, nullptr));
    if (count != 1) throw std::invalid_argument("missing SQLite runtime lease");
    auto &lease = *readLease(env, input);
    requireLease(lease, true);
    lease.connection->gate = Gate::Draining;
    check(napi_get_undefined(env, &value));
    return value;
}

napi_value reserve(napi_env env, napi_callback_info info) {
    size_t count = 2;
    napi_value args[2], value;
    check(napi_get_cb_info(env, info, &count, args, nullptr, nullptr));
    if (count != 2) throw std::invalid_argument("expected a SQLite connection and operation kind");
    auto *lease = hasTag(env, args[0], leaseTag) ? readLease(env, args[0]) : nullptr;
    auto *connection = lease ? lease->connection : readConnection(env, args[0]);
    if (lease) requireLease(*lease);
    if (connection->closed.load() || connection->closing) throw std::logic_error("SQLite connection is closing or closed");
    auto reservation = std::make_unique<Reservation>();
    reservation->connection = connection;
    reservation->lease = lease;
    const auto kind = readString(env, args[1]);
    if (kind == "execute") reservation->action = Action::Execute;
    else if (kind == "inspect-sql") reservation->action = Action::InspectSql;
    else if (kind == "commit") reservation->action = Action::CommitBefore;
    else if (kind == "extension") reservation->action = Action::LoadExtension;
    else if (kind == "observer-activate") reservation->action = Action::ObserverActivate;
    else if (kind == "observer-revoke") reservation->action = Action::ObserverRevoke;
    else if (kind == "close") reservation->action = Action::Close;
    else throw std::invalid_argument("invalid SQLite operation kind");
    const bool explicitQuarantineClose = reservation->action == Action::Close && connection->gate == Gate::Quarantined
        && !connection->lease && !connection->active && connection->pending.empty() && !connection->settling;
    if (!lease && connection->gate != Gate::Host && !explicitQuarantineClose) {
        throw BridgeError("CONNECTION_IN_USE", "SQLite native connection is in use");
    }
    if (lease && reservation->action == Action::Close) throw std::invalid_argument("SQLite runtime leases must drain before release");
    if (connection->nextToken == UINT64_MAX) throw std::overflow_error("SQLite operation generation exhausted");
    reservation->token = ++connection->nextToken;
    check(napi_create_object(env, &value));
    check(napi_type_tag_object(env, value, &reservationTag));
    check(napi_create_reference(env, args[0], 1, &reservation->handle));
    try {
        connection->pending.insert(reservation.get());
        {
            std::lock_guard<std::mutex> guard(connection->registry->mutex);
            connection->registry->operations.insert(reservation.get());
        }
        check(napi_wrap(env, value, reservation.get(), disposeReservation, nullptr, nullptr));
    } catch (...) {
        connection->pending.erase(reservation.get());
        {
            std::lock_guard<std::mutex> guard(connection->registry->mutex);
            connection->registry->operations.erase(reservation.get());
        }
        napi_delete_reference(env, reservation->handle);
        throw;
    }
    if (reservation->action == Action::Close) connection->closing = true;
    reservation.release();
    return value;
}

napi_value operationToken(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value input, value;
    check(napi_get_cb_info(env, info, &count, &input, nullptr, nullptr));
    if (count != 1) throw std::invalid_argument("missing SQLite operation reservation");
    const auto reservation = readReservation(env, input);
    check(napi_create_bigint_uint64(env, reservation->token, &value));
    return value;
}

napi_value finishReservation(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value input, value;
    check(napi_get_cb_info(env, info, &count, &input, nullptr, nullptr));
    if (count != 1) throw std::invalid_argument("missing SQLite operation reservation");
    settleReservation(*readReservation(env, input));
    check(napi_get_undefined(env, &value));
    return value;
}

template <Action action, size_t expected>
napi_value start(napi_env env, napi_callback_info info) {
    napi_value args[expected];
    size_t count = expected;
    check(napi_get_cb_info(env, info, &count, args, nullptr, nullptr));
    if (count != expected && !(action == Action::Execute && (count == 4 || count == 5))) throw std::invalid_argument("invalid SQLite bridge arguments");
    auto work = std::make_unique<Work>();
    work->action = action;
    if constexpr (action == Action::Open || action == Action::OpenNamed) {
        work->opening = std::make_unique<Connection>();
        work->opening->registry = registryFor(env);
        work->connection = work->opening.get();
        work->input = readString(env, args[0]);
        check(napi_get_value_int32(env, args[1], &work->flags));
        check(napi_get_value_int32(env, args[2], &work->busyTimeout));
        auto &connection = *work->connection;
        if constexpr (action == Action::OpenNamed) {
            if (work->input.empty() || work->input.find('\0') != std::string::npos ||
                (work->flags != SQLITE_OPEN_READONLY && work->flags != SQLITE_OPEN_READWRITE && work->flags != (SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE))) {
                throw std::invalid_argument("invalid SQLite named memory source");
            }
            connection.memoryName = work->input;
            {
                std::lock_guard<std::mutex> guard(connection.registry->mutex);
                auto &entry = connection.registry->memory[connection.memoryName];
                if (entry.references == 0) entry.generation = ++connection.registry->nextMemory;
                ++entry.references;
                connection.memoryGeneration = entry.generation;
                connection.namedMemory = true;
            }
            // memdb shares storage while retaining each pager's actual READONLY flag.
            // mode=memory&cache=shared silently accepts writes on a READONLY peer.
            work->input = "file:/monsqlize-" + connection.registry->authority + "-" +
                std::to_string(connection.memoryGeneration) + "?vfs=memdb";
            work->flags |= SQLITE_OPEN_URI | SQLITE_OPEN_PRIVATECACHE;
        } else if (work->input == ":memory:") {
            std::lock_guard<std::mutex> guard(connection.registry->mutex);
            connection.memoryGeneration = ++connection.registry->nextMemory;
            // A name without a leading slash gives memdb a private store, even if
            // another connection supplies the identical URI. The pager enforces RO.
            work->input = "file:monsqlize-private-" + connection.registry->authority + "-" +
                std::to_string(connection.memoryGeneration) + "?vfs=memdb";
            work->flags = (work->flags & ~SQLITE_OPEN_SHAREDCACHE) | SQLITE_OPEN_URI | SQLITE_OPEN_PRIVATECACHE;
        }
    } else if constexpr (action == Action::InspectHandoff) {
        work->handoff = readHandoff(env, args[0]);
        work->connection = work->handoff->connection;
        if (work->handoff->retired || work->connection->handoff != work->handoff || work->connection->gate != Gate::Handoff) {
            throw BridgeError("CONNECTION_IN_USE", "SQLite handoff no longer owns the connection");
        }
    } else if constexpr (action == Action::ReleaseLease) {
        work->lease = readLease(env, args[0]);
        requireLease(*work->lease, true);
        work->connection = work->lease->connection;
        if (work->connection->gate != Gate::Draining || !work->connection->pending.empty() || work->connection->settling) {
            throw BridgeError("CONNECTION_IN_USE", "SQLite runtime lease has unsettled work");
        }
        const auto disposition = readString(env, args[1]);
        if (disposition != "clean" && disposition != "quarantine") throw std::invalid_argument("invalid SQLite lease disposition");
        work->quarantine = disposition == "quarantine";
    } else {
        if (hasTag(env, args[0], reservationTag)) {
            work->reservation = readReservation(env, args[0]);
            if (work->reservation->state != ReservationState::Reserved || work->reservation->action != action) {
                throw std::logic_error("SQLite operation reservation is not dispatchable");
            }
            work->connection = work->reservation->connection;
            if (work->reservation->lease) requireLease(*work->reservation->lease, true);
            else if (work->connection->gate != Gate::Host && !(action == Action::Close && work->connection->gate == Gate::Quarantined)) {
                throw BridgeError("CONNECTION_IN_USE", "SQLite host reservation lost its authority");
            }
        } else {
            work->connection = readConnection(env, args[0]);
            if (work->connection->gate != Gate::Host && !(action == Action::Close && work->connection->gate == Gate::Quarantined
                && !work->connection->lease)) throw BridgeError("CONNECTION_IN_USE", "SQLite native connection is in use");
            if (!work->connection->pending.empty() || work->connection->closing) {
                throw std::logic_error("SQLite connection has admitted work");
            }
        }
        if (work->connection->active) throw std::logic_error("SQLite connection already has native work");
        if (work->connection->settling) throw std::logic_error("SQLite operation settlement is pending");
        if (!work->connection->db) throw std::logic_error("SQLite connection is closed");
        if constexpr (action == Action::Execute || action == Action::InspectSql || action == Action::LoadExtension) {
            work->input = readString(env, args[1]);
        }
        if constexpr (action == Action::CommitBefore) {
            bool exact;
            check(napi_get_value_bigint_int64(env, args[1], &work->commitDeadline, &exact));
            if (!exact || work->commitDeadline <= 0) throw std::invalid_argument("invalid SQLite commit deadline");
        }
        if constexpr (action == Action::ObserverActivate) {
            uint32_t length;
            check(napi_get_array_length(env, args[1], &length));
            if (!length) throw std::invalid_argument("empty SQLite observer registration");
            work->observerPrograms.reserve(length);
            for (uint32_t i = 0; i < length; ++i) {
                napi_value entry, part;
                check(napi_get_element(env, args[1], i, &entry));
                uint32_t width;
                check(napi_get_array_length(env, entry, &width));
                if (width != 7) throw std::invalid_argument("invalid SQLite observer registration");
                ObserverProgram program;
                std::string *fields[] = { &program.schema, &program.table, &program.trigger, &program.sql, &program.objectUUID, &program.captureFingerprint };
                for (uint32_t column = 0; column < 6; ++column) {
                    check(napi_get_element(env, entry, column, &part));
                    *fields[column] = readString(env, part);
                    if (fields[column]->empty() || fields[column]->find('\0') != std::string::npos || fields[column]->size() > UINT32_MAX) {
                        throw std::invalid_argument("invalid SQLite observer text proof");
                    }
                }
                check(napi_get_element(env, entry, 6, &part));
                check(napi_get_value_uint32(env, part, &program.op));
                if (program.op != SQLITE_INSERT && program.op != SQLITE_UPDATE && program.op != SQLITE_DELETE) {
                    throw std::invalid_argument("invalid SQLite observer operation");
                }
                work->observerPrograms.push_back(std::move(program));
            }
        }
        if constexpr (action == Action::InspectSql) {
            bool exact;
            work->token = readToken(env, args[2]);
            if (work->reservation && work->token != work->reservation->token) throw std::invalid_argument("SQLite operation token mismatch");
            if (work->token <= work->connection->lastToken) throw std::invalid_argument("SQLite operation token was already used");
            check(napi_get_value_bigint_int64(env, args[3], &work->operationDeadline, &exact));
            if (!exact || work->operationDeadline < 0) throw std::invalid_argument("invalid SQLite compilation deadline");
            work->connection->lastToken = work->token;
            if (work->token > work->connection->nextToken) work->connection->nextToken = work->token;
        }
        if constexpr (action == Action::Execute) {
            if (count >= 5) {
                bool exact;
                check(napi_get_value_bigint_int64(env, args[4], &work->operationDeadline, &exact));
                if (!exact || work->operationDeadline < 0 || (count == 5 && work->operationDeadline == 0)) throw std::invalid_argument("invalid SQLite operation deadline");
            }
            if (count == 7) {
                bool exactRows, exactBytes;
                check(napi_get_value_bigint_uint64(env, args[5], &work->maxRows, &exactRows));
                check(napi_get_value_bigint_uint64(env, args[6], &work->maxBytes, &exactBytes));
                if (!exactRows || !exactBytes || work->maxRows > 9007199254740991ULL || work->maxBytes > 9007199254740991ULL) {
                    throw std::invalid_argument("invalid SQLite result budget");
                }
            }
            work->token = readToken(env, args[3]);
            if (work->reservation && work->token != work->reservation->token) throw std::invalid_argument("SQLite operation token mismatch");
            if (work->token <= work->connection->lastToken) throw std::invalid_argument("SQLite operation token was already used");
            uint32_t length;
            check(napi_get_array_length(env, args[2], &length));
            work->bindings.reserve(length);
            for (uint32_t i = 0; i < length; ++i) {
                napi_value value;
                check(napi_get_element(env, args[2], i, &value));
                work->bindings.emplace_back(readValue(env, value));
            }
            work->connection->lastToken = work->token;
            if (work->token > work->connection->nextToken) work->connection->nextToken = work->token;
        }
    }
    if (work->input.find('\0') != std::string::npos) throw std::invalid_argument("embedded NUL in SQLite path or statement");
    if (work->connection->active) throw std::logic_error("SQLite connection already has native work");
    return queue(env, std::move(work), action == Action::Open || action == Action::OpenNamed ? nullptr : args[0]);
}

napi_value interrupt(napi_env env, napi_callback_info info) {
    size_t count = 2;
    napi_value args[2], result;
    check(napi_get_cb_info(env, info, &count, args, nullptr, nullptr));
    if (count != 2) throw std::invalid_argument("expected a SQLite connection and operation token");
    const auto reservation = hasTag(env, args[0], reservationTag) ? readReservation(env, args[0]) : nullptr;
    auto &connection = reservation ? *reservation->connection : *readConnection(env, args[0]);
    const uint64_t token = readToken(env, args[1]);
    const bool authority = reservation || (connection.gate == Gate::Host && connection.pending.empty() && connection.settling == 0
        && (!connection.active || !connection.active->reservation));
    const bool active = authority && connection.active && (connection.active->action == Action::Execute || connection.active->action == Action::InspectSql) && connection.active->token == token
        && connection.active->nativeStage.load(std::memory_order_acquire) != 2
        && (!reservation || (reservation->state == ReservationState::Running && connection.active->reservation == reservation));
    if (active) {
        connection.active->interrupted.store(true, std::memory_order_relaxed);
        if (connection.active->nativeStage.load(std::memory_order_acquire) == 1) sqlite3_interrupt(connection.db);
    }
    check(napi_get_boolean(env, active, &result));
    return result;
}

napi_value hasProgressed(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value input, result;
    check(napi_get_cb_info(env, info, &count, &input, nullptr, nullptr));
    if (count != 1) throw std::invalid_argument("missing SQLite native connection");
    auto &connection = *readConnection(env, input);
    const bool progressed = connection.active && connection.active->progressed.load(std::memory_order_relaxed);
    check(napi_get_boolean(env, progressed, &result));
    return result;
}

napi_value validateConnection(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value input;
    check(napi_get_cb_info(env, info, &count, &input, nullptr, nullptr));
    if (count != 1) throw std::invalid_argument("missing SQLite native connection");
    readConnection(env, input);
    return input;
}

napi_value isClosed(napi_env env, napi_callback_info info) {
    size_t count = 1;
    napi_value input, value;
    check(napi_get_cb_info(env, info, &count, &input, nullptr, nullptr));
    if (count != 1) throw std::invalid_argument("missing SQLite native connection");
    check(napi_get_boolean(env, readConnection(env, input)->closed.load(), &value));
    return value;
}

template <napi_callback fn>
napi_value wrap(napi_env env, napi_callback_info info) {
    try {
        return fn(env, info);
    } catch (const BridgeError &error) {
        bool pending = false;
        napi_is_exception_pending(env, &pending);
        if (!pending) napi_throw_error(env, error.code, error.what());
        return nullptr;
    } catch (const std::exception &error) {
        bool pending = false;
        napi_is_exception_pending(env, &pending);
        if (!pending) napi_throw_error(env, nullptr, error.what());
        return nullptr;
    }
}

napi_value init(napi_env env, napi_value exports) {
    const napi_property_descriptor methods[] = {
        { "open", nullptr, wrap<start<Action::Open, 3>>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "openNamed", nullptr, wrap<start<Action::OpenNamed, 3>>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "execute", nullptr, wrap<start<Action::Execute, 7>>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "inspectSql", nullptr, wrap<start<Action::InspectSql, 4>>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "commitBefore", nullptr, wrap<start<Action::CommitBefore, 2>>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "loadExtension", nullptr, wrap<start<Action::LoadExtension, 2>>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "activateObserver", nullptr, wrap<start<Action::ObserverActivate, 2>>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "revokeObserver", nullptr, wrap<start<Action::ObserverRevoke, 1>>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "close", nullptr, wrap<start<Action::Close, 1>>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "interrupt", nullptr, wrap<interrupt>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "hasProgressed", nullptr, wrap<hasProgressed>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "validateConnection", nullptr, wrap<validateConnection>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "reserve", nullptr, wrap<reserve>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "operationToken", nullptr, wrap<operationToken>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "finishReservation", nullptr, wrap<finishReservation>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "isClosed", nullptr, wrap<isClosed>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "beginHandoff", nullptr, wrap<beginHandoff>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "inspectHandoff", nullptr, wrap<start<Action::InspectHandoff, 1>>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "abortHandoff", nullptr, wrap<abortHandoff>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "acceptHandoff", nullptr, wrap<acceptHandoff>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "beginDrain", nullptr, wrap<beginDrain>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "leaseView", nullptr, wrap<leaseView>, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "releaseLease", nullptr, wrap<start<Action::ReleaseLease, 2>>, nullptr, nullptr, nullptr, napi_default, nullptr },
    };
    try {
        auto registry = std::make_unique<std::shared_ptr<Registry>>(std::make_shared<Registry>());
        check(napi_set_instance_data(env, registry.get(), disposeRegistry, nullptr));
        registry.release();
        check(napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods));
        check(napi_set_named_property(env, exports, "sourceId", string(env, sqlite3_sourceid())));
        check(napi_set_named_property(env, exports, "engineBuildHash", string(env, monsqlize_sqlite_engine_build_hash())));
        check(napi_set_named_property(env, exports, "bridgeAbi", integer(env, 6)));
        napi_value options;
        check(napi_create_array(env, &options));
        for (int i = 0; const char *option = sqlite3_compileoption_get(i); ++i) {
            check(napi_set_element(env, options, i, string(env, option)));
        }
        check(napi_set_named_property(env, exports, "compileOptions", options));
        return exports;
    } catch (const std::exception &error) {
        napi_throw_error(env, nullptr, error.what());
        return nullptr;
    }
}

} // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
