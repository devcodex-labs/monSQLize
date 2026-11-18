#ifndef MONSQLIZE_OBSERVER_FUNCTIONS_H
#define MONSQLIZE_OBSERVER_FUNCTIONS_H
#include <sqlite3.h>
#ifdef __cplusplus
extern "C" {
#endif
int monsqlize_register_observer_functions(sqlite3 *db);
#ifdef __cplusplus
}
#endif
#endif
