#ifndef MONSQLIZE_CODEC_H
#define MONSQLIZE_CODEC_H
#include <sqlite3.h>
#include <stddef.h>
#ifdef __cplusplus
extern "C" {
#endif

int monsqlize_register_codec(sqlite3 *db);
void monsqlize_codec_interrupt(sqlite3 *db, int (*callback)(void *), void *opaque);
const char *monsqlize_codec_error(sqlite3 *db);
int monsqlize_valid_utf8(const unsigned char *text, size_t length);
int monsqlize_sqlite_value_text_size(sqlite3_value *value, sqlite3_uint64 *bytes);

#ifdef __cplusplus
}
#endif
#endif
