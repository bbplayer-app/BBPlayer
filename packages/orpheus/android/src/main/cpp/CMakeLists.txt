cmake_minimum_required(VERSION 3.22.1)
project(orpheus_tags LANGUAGES CXX)

include(FetchContent)

# Android 15 的 16 KB page size 设备要求 .so 的 LOAD 段按 16 KB 对齐。
# NDK r28 起才默认开启，这里用的 r27 需要显式传给链接器。
set(ORPHEUS_16KB_ALIGN "-Wl,-z,max-page-size=16384")

# 只编我们要用的格式：B 站下载都是 MP4（AAC / 杜比 ec-3），Hi-Res 导出为 FLAC
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(BUILD_TESTING OFF CACHE BOOL "" FORCE)
set(BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(BUILD_BINDINGS OFF CACHE BOOL "" FORCE)
set(WITH_ZLIB OFF CACHE BOOL "" FORCE)
set(WITH_APE OFF CACHE BOOL "" FORCE)
set(WITH_ASF OFF CACHE BOOL "" FORCE)
set(WITH_DSF OFF CACHE BOOL "" FORCE)
set(WITH_MATROSKA OFF CACHE BOOL "" FORCE)
set(WITH_MOD OFF CACHE BOOL "" FORCE)
set(WITH_RIFF OFF CACHE BOOL "" FORCE)
set(WITH_SHORTEN OFF CACHE BOOL "" FORCE)
set(WITH_TRUEAUDIO OFF CACHE BOOL "" FORCE)
set(WITH_MP4 ON CACHE BOOL "" FORCE)
set(WITH_VORBIS ON CACHE BOOL "" FORCE)
set(VISIBILITY_HIDDEN ON CACHE BOOL "" FORCE)

FetchContent_Declare(
    taglib
    URL https://github.com/taglib/taglib/releases/download/v2.3.2/taglib-2.3.2.tar.gz
    URL_HASH SHA256=3ca2d8afaa7f1cf7f6ed10e511ebc368bfacd6dcaa3dbfa690b89e502e8963dc
)
FetchContent_MakeAvailable(taglib)

add_library(orpheus_tags SHARED orpheus_tags.cpp)
target_compile_features(orpheus_tags PRIVATE cxx_std_17)
# TagLib 只给安装后的头文件路径，作为子项目时要自己指到源码目录
target_include_directories(orpheus_tags PRIVATE
    ${taglib_SOURCE_DIR}/taglib
    ${taglib_SOURCE_DIR}/taglib/toolkit
    ${taglib_BINARY_DIR}
)
target_compile_options(orpheus_tags PRIVATE -Os -fvisibility=hidden)
target_link_libraries(orpheus_tags PRIVATE tag log)
target_link_options(orpheus_tags PRIVATE -Wl,--gc-sections -Wl,--exclude-libs,ALL ${ORPHEUS_16KB_ALIGN})

# 变速不变调：Signalsmith Stretch（MIT，只有头文件），依赖它的 Signalsmith Linear（MIT，FFT 等）
FetchContent_Declare(
    signalsmith_linear
    URL https://github.com/Signalsmith-Audio/linear/archive/7bb1c8f36794d6980080ce817c91f8da8fe56a66.tar.gz
    URL_HASH SHA256=07dfbe843844f6f15b732e6f7e53c9fcfc9f224b2581e4fc572b7ef922037034
)
FetchContent_Declare(
    signalsmith_stretch
    URL https://github.com/Signalsmith-Audio/signalsmith-stretch/archive/88061fd4eda56a2353c5d65c74aa3f4ccf76f9da.tar.gz
    URL_HASH SHA256=4dc468e46f208415ca66567cacfd8fb22b01d321fcdb4c2452278fee2426b09d
)
# 只要头文件，不走它们自己的 CMake
FetchContent_GetProperties(signalsmith_linear)
if(NOT signalsmith_linear_POPULATED)
    FetchContent_Populate(signalsmith_linear)
endif()
FetchContent_GetProperties(signalsmith_stretch)
if(NOT signalsmith_stretch_POPULATED)
    FetchContent_Populate(signalsmith_stretch)
endif()

add_library(orpheus_stretch SHARED orpheus_stretch.cpp)
target_compile_features(orpheus_stretch PRIVATE cxx_std_17)
target_include_directories(orpheus_stretch PRIVATE
    ${signalsmith_linear_SOURCE_DIR}/include
    ${signalsmith_stretch_SOURCE_DIR}/include
)
# 算量大，Debug 包也要开优化，否则慢近十倍
target_compile_options(orpheus_stretch PRIVATE -O3 -fvisibility=hidden)
target_link_libraries(orpheus_stretch PRIVATE log)
target_link_options(orpheus_stretch PRIVATE -Wl,--gc-sections ${ORPHEUS_16KB_ALIGN})
