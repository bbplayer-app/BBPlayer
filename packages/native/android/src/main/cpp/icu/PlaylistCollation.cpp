#include "sqlite3.h"
#include <unicode/ucol.h>

namespace expo {
namespace {
int compareTitles(void *context, int leftSize, const void *left,
                  int rightSize, const void *right) {
  UErrorCode status = U_ZERO_ERROR;
  return ucol_strcollUTF8(static_cast<const UCollator *>(context),
                          static_cast<const char *>(left), leftSize,
                          static_cast<const char *>(right), rightSize, &status);
}

void closeCollator(void *context) {
  ucol_close(static_cast<UCollator *>(context));
}
} // namespace

int registerPlaylistCollation(sqlite3 *db) {
  UErrorCode status = U_ZERO_ERROR;
  UCollator *collator = ucol_open("zh", &status);
  if (U_FAILURE(status) || !collator) return SQLITE_ERROR;

  ucol_setAttribute(collator, UCOL_STRENGTH, UCOL_PRIMARY, &status);
  ucol_setAttribute(collator, UCOL_NUMERIC_COLLATION, UCOL_ON, &status);
  ucol_setAttribute(collator, UCOL_ALTERNATE_HANDLING, UCOL_SHIFTED, &status);
  if (U_FAILURE(status)) {
    ucol_close(collator);
    return SQLITE_ERROR;
  }

  int rc = exsqlite3_create_collation_v2(db, "BB_ZH", SQLITE_UTF8, collator,
                                        compareTitles, closeCollator);
  // SQLite takes ownership only on successful registration.
  if (rc != SQLITE_OK) ucol_close(collator);
  return rc;
}
} // namespace expo
