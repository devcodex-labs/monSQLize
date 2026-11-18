/* Included after the pinned amalgamation. The native bridge measures before copying or converting text. */
#include "codec.h"

static int msq_physical_text_size(Mem *value, sqlite3_uint64 *bytes) {
    int result = SQLITE_OK;
    if (!value || !(value->flags & MEM_Str) || value->n < 0 || (value->n && !value->z)) {
        result = SQLITE_MISMATCH;
        goto done;
    }
    const unsigned char *text = (const unsigned char *)value->z;
    const size_t length = (size_t)value->n;
    *bytes = 0;
    if (value->enc == SQLITE_UTF8) {
        if (!monsqlize_valid_utf8(text, length)) result = SQLITE_MISMATCH;
        else *bytes = length;
        goto done;
    }
    if ((value->enc != SQLITE_UTF16LE && value->enc != SQLITE_UTF16BE) || (length & 1)) {
        result = SQLITE_MISMATCH;
        goto done;
    }
    const int littleEndian = value->enc == SQLITE_UTF16LE;
    for (size_t index = 0; index < length; index += 2) {
        unsigned character = littleEndian ? text[index] | ((unsigned)text[index + 1] << 8)
            : ((unsigned)text[index] << 8) | text[index + 1];
        if (character >= 0xdc00 && character <= 0xdfff) { result = SQLITE_MISMATCH; break; }
        if (character >= 0xd800 && character <= 0xdbff) {
            index += 2;
            if (index >= length) { result = SQLITE_MISMATCH; break; }
            const unsigned next = littleEndian ? text[index] | ((unsigned)text[index + 1] << 8)
                : ((unsigned)text[index] << 8) | text[index + 1];
            if (next < 0xdc00 || next > 0xdfff) { result = SQLITE_MISMATCH; break; }
            *bytes += 4;
        } else *bytes += character < 0x80 ? 1 : character < 0x800 ? 2 : 3;
    }
done:
    return result;
}

/* UDF arguments already hold SQLite's connection mutex and are protected values. */
int monsqlize_sqlite_value_text_size(sqlite3_value *value, sqlite3_uint64 *bytes) {
    return msq_physical_text_size((Mem *)value, bytes);
}

int monsqlize_sqlite_text_size(sqlite3_stmt *statement, int column, sqlite3_uint64 *bytes) {
    sqlite3 *db = sqlite3_db_handle(statement);
    sqlite3_mutex_enter(sqlite3_db_mutex(db));
    Mem *value = (Mem *)sqlite3_column_value(statement, column);
    const int result = msq_physical_text_size(value, bytes);
    sqlite3_mutex_leave(sqlite3_db_mutex(db));
    return result;
}
