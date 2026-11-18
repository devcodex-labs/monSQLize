#include "codec.h"
#include "quickjs.h"
#include "codec-bundle.h"
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    sqlite3 *db;
    JSRuntime *runtime;
    JSContext *context;
    JSValue functions;
    int (*interrupt)(void *);
    void *opaque;
    const char *error;
} Codec;

static const char *client_key = "monsqlize.codec.v1";

int monsqlize_valid_utf8(const unsigned char *text, size_t length) {
    size_t index = 0;
    while (index < length) {
        const unsigned first = text[index++];
        if (first < 0x80) continue;
        unsigned remaining, code, minimum;
        if (first >= 0xc2 && first <= 0xdf) { remaining = 1; code = first & 31; minimum = 0x80; }
        else if (first >= 0xe0 && first <= 0xef) { remaining = 2; code = first & 15; minimum = 0x800; }
        else if (first >= 0xf0 && first <= 0xf4) { remaining = 3; code = first & 7; minimum = 0x10000; }
        else return 0;
        if (remaining > length - index) return 0;
        while (remaining--) {
            const unsigned next = text[index++];
            if ((next & 0xc0) != 0x80) return 0;
            code = (code << 6) | (next & 63);
        }
        if (code < minimum || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return 0;
    }
    return 1;
}

static void destroy_codec(void *pointer) {
    Codec *codec = pointer;
    if (codec->runtime) {
        JS_UpdateStackTop(codec->runtime);
        JS_SetInterruptHandler(codec->runtime, NULL, NULL);
        if (codec->context) {
            JS_FreeValue(codec->context, codec->functions);
            JS_FreeContext(codec->context);
        }
        JS_FreeRuntime(codec->runtime);
    }
    sqlite3_free(codec);
}

static int interrupt_codec(JSRuntime *runtime, void *pointer) {
    (void)runtime;
    Codec *codec = pointer;
    return sqlite3_is_interrupted(codec->db) || (codec->interrupt && codec->interrupt(codec->opaque));
}

static void report_failure(sqlite3_context *context, Codec *codec, const char *code) {
    codec->error = code;
    sqlite3_result_error(context, code, -1);
}

static int initialize_vm(Codec *codec) {
    if (codec->context && JS_IsObject(codec->functions)) {
        JS_UpdateStackTop(codec->runtime);
        return 1;
    }
    if (codec->runtime) {
        JS_UpdateStackTop(codec->runtime);
        if (codec->context) {
            JS_FreeValue(codec->context, codec->functions);
            JS_FreeContext(codec->context);
        }
        JS_FreeRuntime(codec->runtime);
        codec->runtime = NULL;
        codec->context = NULL;
    }
    codec->runtime = JS_NewRuntime();
    if (!codec->runtime) return 0;
    JS_SetMaxStackSize(codec->runtime, 512 * 1024);
    JS_SetInterruptHandler(codec->runtime, interrupt_codec, codec);
    codec->context = JS_NewContext(codec->runtime);
    codec->functions = JS_UNDEFINED;
    if (!codec->context) return 0;
    JSValue evaluated = JS_Eval(codec->context, (const char *)monsqlize_codec_bundle,
        sizeof(monsqlize_codec_bundle) - 1, "monsqlize-codec-v1", JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_STRICT);
    if (JS_IsException(evaluated)) {
        JS_FreeValue(codec->context, JS_GetException(codec->context));
        return 0;
    }
    JS_FreeValue(codec->context, evaluated);
    JSValue global = JS_GetGlobalObject(codec->context);
    codec->functions = JS_GetPropertyStr(codec->context, global, "__msqCodec");
    JS_FreeValue(codec->context, global);
    return JS_IsObject(codec->functions);
}

static void codec_function(sqlite3_context *context, int argc, sqlite3_value **argv) {
    Codec *codec = sqlite3_user_data(context);
    codec->error = NULL;
    const int validation = argc == 2;
    const int text_index = validation ? 1 : 0;
    if (sqlite3_value_type(argv[text_index]) != SQLITE_TEXT || (validation && sqlite3_value_type(argv[0]) != SQLITE_TEXT)) {
        report_failure(context, codec, "VALUE_DECODE_FAILED");
        return;
    }
    for (int index = 0; index < argc; ++index) {
        sqlite3_uint64 bytes;
        if (monsqlize_sqlite_value_text_size(argv[index], &bytes) != SQLITE_OK) {
            report_failure(context, codec, "VALUE_DECODE_FAILED");
            return;
        }
    }
    if (!initialize_vm(codec)) {
        report_failure(context, codec, interrupt_codec(codec->runtime, codec)
            ? "OPERATION_CANCELLED" : "EXTENSION_UNAVAILABLE");
        return;
    }
    const unsigned char *text = sqlite3_value_text(argv[text_index]);
    const int length = sqlite3_value_bytes(argv[text_index]);
    if (!text) { sqlite3_result_error_nomem(context); return; }
    if (!monsqlize_valid_utf8(text, (size_t)length)) {
        report_failure(context, codec, "VALUE_DECODE_FAILED");
        return;
    }
    // Bound native parsing allocations relative to the actual input, including VM overhead.
    const size_t base = 16 * 1024 * 1024;
    const size_t input = (size_t)length;
    JS_SetMemoryLimit(codec->runtime, input > (SIZE_MAX - base) / 64 ? SIZE_MAX : base + input * 64);
    JSValue function = JS_GetPropertyStr(codec->context, codec->functions, "documentIdentity");
    JSValue argument = JS_NewStringLen(codec->context, (const char *)text, (size_t)length);
    JSValue result = JS_Call(codec->context, function, JS_UNDEFINED, 1, &argument);
    JS_FreeValue(codec->context, argument);
    JS_FreeValue(codec->context, function);
    if (JS_IsException(result)) {
        JSValue exception = JS_GetException(codec->context);
        JSValue code_value = JS_GetPropertyStr(codec->context, exception, "code");
        JSValue message_value = JS_GetPropertyStr(codec->context, exception, "message");
        const char *code = JS_ToCString(codec->context, code_value);
        const char *message = JS_ToCString(codec->context, message_value);
        const char *known = "VALUE_DECODE_FAILED";
        if (code && strcmp(code, "CODEC_VERSION_UNSUPPORTED") == 0) known = "CODEC_VERSION_UNSUPPORTED";
        else if (code && strcmp(code, "RESOURCE_LIMIT") == 0) known = "RESOURCE_LIMIT";
        else if (interrupt_codec(codec->runtime, codec)) known = "OPERATION_CANCELLED";
        else if ((!code || strcmp(code, "undefined") == 0) && message
            && (strcmp(message, "out of memory") == 0 || strstr(message, "stack overflow"))) known = "RESOURCE_LIMIT";
        JS_FreeCString(codec->context, code);
        JS_FreeCString(codec->context, message);
        JS_FreeValue(codec->context, code_value);
        JS_FreeValue(codec->context, message_value);
        JS_FreeValue(codec->context, exception);
        report_failure(context, codec, known);
        return;
    }
    size_t result_length;
    const char *identity = JS_ToCStringLen(codec->context, &result_length, result);
    if (!identity) {
        JS_FreeValue(codec->context, result);
        JS_FreeValue(codec->context, JS_GetException(codec->context));
        report_failure(context, codec, "VALUE_DECODE_FAILED");
        return;
    }
    if (validation) {
        const unsigned char *expected = sqlite3_value_text(argv[0]);
        const int expected_length = sqlite3_value_bytes(argv[0]);
        if (!expected) sqlite3_result_error_nomem(context);
        else if ((size_t)expected_length != result_length || memcmp(expected, identity, result_length) != 0) {
            report_failure(context, codec, "VALUE_DECODE_FAILED");
        } else sqlite3_result_int(context, 1);
    } else sqlite3_result_text64(context, identity, result_length, SQLITE_TRANSIENT, SQLITE_UTF8);
    JS_FreeCString(codec->context, identity);
    JS_FreeValue(codec->context, result);
    JS_RunGC(codec->runtime);
}

int monsqlize_register_codec(sqlite3 *db) {
    if (sqlite3_get_clientdata(db, client_key)) return SQLITE_OK;
    Codec *codec = sqlite3_malloc64(sizeof(*codec));
    if (!codec) return SQLITE_NOMEM;
    memset(codec, 0, sizeof(*codec));
    codec->db = db;
    codec->functions = JS_UNDEFINED;
    int rc = sqlite3_set_clientdata(db, client_key, codec, destroy_codec);
    if (rc != SQLITE_OK) return rc; // SQLite invokes the destructor on registration failure.
    const int flags = SQLITE_UTF8 | SQLITE_DETERMINISTIC | SQLITE_INNOCUOUS;
    rc = sqlite3_create_function_v2(db, "monsqlize_document_identity", 1, flags, codec, codec_function, NULL, NULL, NULL);
    if (rc == SQLITE_OK) rc = sqlite3_create_function_v2(db, "monsqlize_document_valid", 2, flags, codec, codec_function, NULL, NULL, NULL);
    return rc;
}

void monsqlize_codec_interrupt(sqlite3 *db, int (*callback)(void *), void *opaque) {
    Codec *codec = sqlite3_get_clientdata(db, client_key);
    if (!codec) return;
    codec->interrupt = callback;
    codec->opaque = opaque;
    codec->error = NULL;
}

const char *monsqlize_codec_error(sqlite3 *db) {
    Codec *codec = sqlite3_get_clientdata(db, client_key);
    return codec ? codec->error : NULL;
}
