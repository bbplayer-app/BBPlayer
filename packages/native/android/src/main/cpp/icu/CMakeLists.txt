cmake_minimum_required(VERSION 3.18)
include(FetchContent)

FetchContent_Declare(icu4c
    URL https://github.com/unicode-org/icu/releases/download/release-78.3/icu4c-78.3-sources.tgz
    URL_HASH SHA256=3a2e7a47604ba702f345878308e6fefeca612ee895cf4a5f222e7955fabfe0c0
)
FetchContent_MakeAvailable(icu4c)
set(icu_src "${icu4c_SOURCE_DIR}/source")

file(GLOB common "${icu_src}/common/*.cpp")
file(GLOB collation
    "${icu_src}/i18n/*coll*.cpp"
    "${icu_src}/i18n/ucol*.cpp"
    "${icu_src}/i18n/bocsu.cpp"
    "${icu_src}/i18n/ucln_in.cpp"
    "${icu_src}/i18n/coleitr.cpp"
    "${icu_src}/i18n/sortkey.cpp"
)
add_library(bb_icu STATIC ${common} ${collation} CollationData.cpp)
target_include_directories(bb_icu PUBLIC "${icu_src}/common" "${icu_src}/i18n")
target_compile_definitions(bb_icu PUBLIC
    U_STATIC_IMPLEMENTATION
    UCONFIG_ONLY_COLLATION=1
    UCONFIG_NO_CONVERSION=1
    UCONFIG_NO_FILE_IO=1
    UCONFIG_NO_SERVICE=1
)
set_source_files_properties(${common} PROPERTIES COMPILE_DEFINITIONS U_COMMON_IMPLEMENTATION)
set_source_files_properties(${collation} PROPERTIES COMPILE_DEFINITIONS U_I18N_IMPLEMENTATION)
target_compile_options(bb_icu PRIVATE -Os -fvisibility=hidden -fvisibility-inlines-hidden
    -ffunction-sections -fdata-sections)

# Rebuild the little-endian subset from the pinned archive with ICU's icupkg:
# printf 'coll/root.res\ncoll/ucadata.icu\ncoll/zh.res\n' > items.txt
# icupkg -x items.txt /path/to/icu/source/data/in/icudt78l.dat
# icupkg -a items.txt new icudt78l.dat
set(data_file "${CMAKE_CURRENT_SOURCE_DIR}/icudt78l.dat")
set_source_files_properties(CollationData.cpp PROPERTIES
    OBJECT_DEPENDS "${data_file}"
    COMPILE_DEFINITIONS "ICU_DATA_FILE=\"${data_file}\""
)
