#!/bin/bash
# 把 Lyricon Provider SDK 的源码同步到 Orpheus 包里。
#
# 上游：https://github.com/tomakino/lyricon-api
# 我们按「发布版本」对齐（git tag，如 v1.1.0），不跟 master 的 commit：
# master 上经常有中途保存的半成品，而 tag 对应 Maven Central 上实际发布的 SDK。
#
# 为什么复制源码而不直接依赖 Maven 包：上游用较新的 Kotlin 编译（目前 2.4），
# 而我们跟随 React Native 的 Kotlin 版本（目前 2.2），编译器读不了新版本的元数据，
# 并且会把整个 App 的 kotlin-stdlib 一起拉高。
#
# 用法：./scripts/update-lyricon.sh [tag]
#   不传 tag 时使用上游最新的 tag。
# 例子：./scripts/update-lyricon.sh v1.1.0

set -euo pipefail

LYRICON_REPO="https://github.com/tomakino/lyricon-api.git"
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
TARGET_JAVA_DIR="$ROOT_DIR/packages/orpheus/android/src/main/java"
TARGET_AIDL_DIR="$ROOT_DIR/packages/orpheus/android/src/main/aidl"
VERSION_FILE="$ROOT_DIR/packages/orpheus/.lyricon_version"
# 需要的上游模块：model（歌词数据类）、contract（AIDL 与跨进程契约）、provider（SDK 本体）
MODULES=(model contract provider)

TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/lyricon-update.XXXXXX")"
trap 'rm -rf "$TEMP_DIR"' EXIT

TAG="${1:-}"
if [ -z "$TAG" ]; then
    echo "🔍 查询上游最新的 tag..."
    TAG="$(git ls-remote --tags --refs --sort=-v:refname "$LYRICON_REPO" | head -n1 | sed 's#.*refs/tags/##')"
    if [ -z "$TAG" ]; then
        echo "❌ 上游没有任何 tag" >&2
        exit 1
    fi
fi

echo "🔄 同步 Lyricon SDK 源码，版本：${TAG}"

# 1. 拉取指定 tag
echo "📥 Clone $LYRICON_REPO@$TAG..."
git -c advice.detachedHead=false clone --quiet --depth=1 --branch "$TAG" "$LYRICON_REPO" "$TEMP_DIR/repo"
SRC="$TEMP_DIR/repo"

# 2. 读取这个 tag 对应的 SDK 版本号，并检查模块是否都存在
SDK_VERSION="$(sed -n 's/^extra\["providerSdkVersion"\] *= *"\(.*\)"/\1/p' "$SRC/build.gradle.kts")"
if [ -z "$SDK_VERSION" ]; then
    echo "❌ 没能在 build.gradle.kts 里找到 providerSdkVersion，上游结构可能变了" >&2
    exit 1
fi
for module in "${MODULES[@]}"; do
    if [ ! -d "$SRC/$module/src/main/kotlin/io" ]; then
        echo "❌ 上游缺少模块 $module/src/main/kotlin，结构可能变了，请先检查再更新" >&2
        exit 1
    fi
done
echo "  - SDK 版本：${SDK_VERSION}"

# 3. 清理旧源码（只动 io/github/proify/lyricon）
echo "🧹 清理旧的 Lyricon 源码..."
rm -rf "$TARGET_JAVA_DIR/io/github/proify/lyricon"
rm -rf "$TARGET_AIDL_DIR/io/github/proify/lyricon"

# 4. 复制源码
echo "📂 复制源码..."
mkdir -p "$TARGET_JAVA_DIR" "$TARGET_AIDL_DIR"
for module in "${MODULES[@]}"; do
    cp -R "$SRC/$module/src/main/kotlin/io" "$TARGET_JAVA_DIR/"
    if [ -d "$SRC/$module/src/main/aidl/io" ]; then
        cp -R "$SRC/$module/src/main/aidl/io" "$TARGET_AIDL_DIR/"
    fi
    echo "  - $module"
done

# 5. 记录版本（tag 与 SDK 版本号）
printf '%s\n' "$TAG" > "$VERSION_FILE"
echo "📝 $VERSION_FILE -> ${TAG}"

echo "✅ 同步完成：${TAG}（SDK ${SDK_VERSION}）"
echo "   请编译 orpheus 确认能通过：cd apps/mobile/android && ./gradlew :bbplayer-orpheus:compileDebugKotlin"
