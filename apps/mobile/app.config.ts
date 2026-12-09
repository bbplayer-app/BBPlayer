import { execSync } from 'child_process'

import expoAsset from 'expo-asset/plugin'
import expoBuildProperties from 'expo-build-properties/plugin'
import expoDevClient from 'expo-dev-client/plugin'
import expoFont from 'expo-font/plugin'
import expoImage from 'expo-image/plugin'
import expoMediaLibrary from 'expo-media-library/plugin'
import expoRouter from 'expo-router/plugin'
import expoSharing from 'expo-sharing/plugin'
import expoSqlite from 'expo-sqlite/plugin'
import expoWebBrowser from 'expo-web-browser/plugin'
import type { ConfigContext, ExpoConfig } from 'expo/config'
import bootsplash from 'react-native-bootsplash/expo'

import bootSplashColors from './boot-splash-colors.json'
import { version } from './package.json'

const IS_DEV = process.env.APP_VARIANT === 'development'
const IS_PREVIEW = process.env.APP_VARIANT === 'preview'

// 只有官方构建才连接 BBPlayer 的更新服务。从源码直接构建（包括下游二次开发）
// 时默认关闭，避免官方 OTA 把别人的 JS 覆盖掉，也避免请求官方接口。
// 官方打包流程在 eas.json 和热更新发布脚本里显式注入该变量。
const IS_OFFICIAL_BUILD = process.env.BBPLAYER_OFFICIAL_BUILD === '1'
const UPDATE_SERVER_URL = 'https://updates.bbplayer.roitium.com'
const APP_ICON = './assets/images/icon.png'

const UPDATE_CHANNEL = IS_DEV
	? 'development'
	: IS_PREVIEW
		? 'preview'
		: 'production'

type ExpoExtra = {
	eas: {
		projectId: string
	}
	updateManifestUrl?: string
	updateServerUrl?: string
	updateChannel?: string
}

const EXPO_EXTRA: ExpoExtra = {
	eas: {
		projectId: '1cbd8d50-e322-4ead-98b6-4ee8b6f2a707',
	},
}

if (IS_OFFICIAL_BUILD) {
	EXPO_EXTRA.updateManifestUrl = 'https://be.bbplayer.roitium.com/update.json'
	EXPO_EXTRA.updateServerUrl = UPDATE_SERVER_URL
	EXPO_EXTRA.updateChannel = UPDATE_CHANNEL
}

// 使用 git commit 数量作为 versionCode
const getVersionCode = (): number => {
	const versionCodeEnv =
		// env 获取到的不可能是 string，我们这么做只是为了让 eslint 开心
		(process.env.VERSION_CODE as string | undefined | number) ?? undefined

	const pwd = process.cwd()
	// EAS 环境的行为很奇怪，似乎不会复制 .git 目录，所以需要特殊强制外部提供 versionCode
	const isInEAS = pwd.includes('eas-build-local-nodejs')

	if (typeof versionCodeEnv === 'string') {
		const versionCode = parseInt(versionCodeEnv, 10)

		if (!isNaN(versionCode) && versionCode > 0) {
			return versionCode
		}
	} else if (!isInEAS) {
		const versionCodeString = execSync('git rev-list --count HEAD')
			.toString()
			.trim()

		const versionCode = parseInt(versionCodeString, 10)

		if (!isNaN(versionCode) && versionCode > 0) {
			return versionCode
		}
	}

	throw new Error('VERSION_CODE environment variable is required or not in EAS')
}

const versionCode = getVersionCode()

const getUniqueIdentifier = () => {
	if (IS_DEV) {
		return 'com.roitium.bbplayer.dev'
	}

	if (IS_PREVIEW) {
		return 'com.roitium.bbplayer.preview'
	}

	return 'com.roitium.bbplayer'
}

const getAppName = () => {
	if (IS_DEV) {
		return 'BBPlayer (Dev)'
	}

	if (IS_PREVIEW) {
		return 'BBPlayer (Preview)'
	}

	return 'BBPlayer'
}

// oxlint-disable-next-line @typescript-eslint/no-unused-vars
export default ({ config }: ConfigContext): ExpoConfig => {
	return {
		name: getAppName(),
		slug: 'bbplayer',
		version: version,
		orientation: 'default',
		icon: APP_ICON,
		scheme: 'bbplayer',
		userInterfaceStyle: 'automatic',
		platforms: ['android', 'ios'],
		android: {
			adaptiveIcon: {
				foregroundImage: './assets/images/adaptive-icon.png',
				monochromeImage: './assets/images/adaptive-icon.png',
				backgroundColor: '#ffffff',
			},
			package: getUniqueIdentifier(),
			versionCode: versionCode,
			runtimeVersion: { policy: 'appVersion' },
			intentFilters: [
				{
					action: 'VIEW',
					autoVerify: true,
					data: [
						{
							scheme: 'https',
							host: 'bbplayer.roitium.com',
							pathPrefix: '/app/link-to',
						},
					],
					category: ['BROWSABLE', 'DEFAULT'],
				},
				{
					action: 'VIEW',
					autoVerify: true,
					data: [
						{
							scheme: 'https',
							host: 'app.bbplayer.roitium.com',
							pathPrefix: '/app/link-to',
						},
					],
					category: ['BROWSABLE', 'DEFAULT'],
				},
			],
		},
		plugins: [
			'./expo-plugins/withProductionDebugSigning',
			'./expo-plugins/withKotlinSerialization',
			// './expo-plugins/withAndroidPlugin',
			'./expo-plugins/withAndroidGradleProperties',
			'./expo-plugins/withSentryLogcat',
			'./expo-plugins/withSentryAnrThreadDump',
			// JS 与原生依赖的许可证在构建时合并成一份，显示在「关于 → 第三方组件许可」
			'react-native-legal',
			'./expo-plugins/withLicenseOverrides',
			[
				'./expo-plugins/withAndroidTv',
				{ banner: './assets/images/tv-banner.png' },
			],
			[
				'./expo-plugins/withAbiFilters',
				{
					abiFilters:
						typeof process.env.ABI_FILTERS === 'string'
							? process.env.ABI_FILTERS.split(',')
							: ['arm64-v8a'],
				},
			],
			expoDevClient({
				launchMode: 'most-recent',
			}),
			bootsplash({
				logo: './assets/images/splash-icon.png',
				logoWidth: 120,
				background: bootSplashColors.light,
				assetsOutput: 'assets/bootsplash',
			}),
			'./expo-plugins/withDynamicBootSplash',
			[
				'@sentry/react-native/expo',
				{
					url: 'https://sentry.io/',
					project: 'bbplayer',
					organization: 'roitium',
					experimental_android: {
						enableAndroidGradlePlugin: true,
						uploadNativeSymbols: true,
						autoUploadNativeSymbols: true,
						includeNativeSources: true,
					},
				},
			],
			expoBuildProperties({
				android: {
					usesCleartextTraffic: true,
					enableMinifyInReleaseBuilds: false,
					enableShrinkResourcesInReleaseBuilds: false,
					// 在 APK 里压缩 .so。GitHub Release 原样下发 APK，不会像 Play 那样二次压缩，
					// 不压缩时 arm64 包里 .so 有 53 MB，压缩后约 19 MB；代价是安装时要解压一份到存储
					useLegacyPackaging: true,
					minSdkVersion: 26,
					packagingOptions: {
						pickFirst: ['lib/*/libNitroModules.so'],
					},
					usePrecompiledHeaders: true,
					extraProguardRules: `
          -dontwarn expo.modules.kotlin.**
-dontwarn expo.modules.webview.**
# --- 修复模态框打不开的问题 ---
-keepclassmembers class * {
    void updatePath();
}
# --- 修复模态框打不开的问题 ---
# --- 来自 retrofit2.pro ---
-keepattributes Signature, InnerClasses, EnclosingMethod
-keepattributes RuntimeVisibleAnnotations, RuntimeVisibleParameterAnnotations
-keepattributes AnnotationDefault
-keepclassmembers,allowshrinking,allowobfuscation interface * {
    @retrofit2.http.* <methods>;
}
-dontwarn org.codehaus.mojo.animal_sniffer.IgnoreJRERequirement
-dontwarn javax.annotation.**
-dontwarn kotlin.Unit
-dontwarn retrofit2.KotlinExtensions
-dontwarn retrofit2.KotlinExtensions$*
-if interface * { @retrofit2.http.* <methods>; }
-keep,allowobfuscation interface <1>
-if interface * { @retrofit2.http.* <methods>; }
-keep,allowobfuscation interface * extends <1>
-keep,allowoptimization,allowshrinking,allowobfuscation class kotlin.coroutines.Continuation
-if interface * { @retrofit2.http.* public *** *(...); }
-keep,allowoptimization,allowshrinking,allowobfuscation class <3>
-keep,allowoptimization,allowshrinking,allowobfuscation class retrofit2.Response
# --- 来自 retrofit2.pro ---
# --- 来自 SuperLyricApi ---
-keep class com.hchen.superlyricapi.* {*;}
# --- 来自 SuperLyricApi ---
# --- 来自 Lyricon ---
-keep class io.github.proify.lyricon.** {*;}
# --- 来自 Lyricon ---
-dontwarn java.awt.**
-dontwarn javax.imageio.**
-dontwarn org.jaudiotagger.**
-keep class org.jaudiotagger.** { *; }
-keep class expo.modules.kotlin.services.FilePermissionService$** { *; }
-keep class expo.modules.kotlin.services.FilePermissionService { *; }
-keepclassmembers class expo.modules.kotlin.jni.worklets.WorkletNativeRuntime {
    com.facebook.jni.HybridData mHybridData;
}
			`,
				},
				ios: {
					useFrameworks: 'static',
				},
			}),
			expoAsset({
				assets: ['./assets/images/media3_notification_small_icon.png'],
			}),
			expoFont(),
			[
				'react-native-edge-to-edge',
				{
					android: {
						parentTheme: 'Material3',
					},
				},
			],
			expoWebBrowser(),
			expoSqlite(),
			expoRouter(),
			'@rnrepo/expo-config-plugin',
			expoMediaLibrary({
				photosPermission: '允许 $(PRODUCT_NAME) 访问您的相册',
				savePhotosPermission: '允许 $(PRODUCT_NAME) 保存图片到您的相册',
				isAccessMediaLocationEnabled: true,
			}),
			expoImage(),
			expoSharing({
				ios: {
					enabled: false,
				},
				android: {
					enabled: true,
					singleShareMimeTypes: ['text/*'],
					multipleShareMimeTypes: ['text/*'],
				},
			}),
			'react-native-nitro-fetch',
			'expo-secure-store',
		],
		experiments: {
			reactCompiler: true,
			typedRoutes: true,
		},
		extra: EXPO_EXTRA,
		owner: 'roitium',
		ios: {
			icon: { light: APP_ICON, dark: APP_ICON },
			supportsTablet: true,
			bundleIdentifier: 'com.roitium.bbplayer',
			runtimeVersion: {
				policy: 'appVersion',
			},
			infoPlist: {
				UIBackgroundModes: ['audio'],
				// B 站封面常是 http 地址，与 Android 的 usesCleartextTraffic 保持一致。
				// 不能同时声明 NSAllowsLocalNetworking，否则系统会忽略这一项。
				NSAppTransportSecurity: {
					NSAllowsArbitraryLoads: true,
				},
				UIAppFonts: ['MaterialDesignIcons.ttf'],
			},
		},
		updates: {
			enabled: IS_OFFICIAL_BUILD,
			url: `${UPDATE_SERVER_URL}/api/manifest`,
			requestHeaders: {
				'expo-channel-name': UPDATE_CHANNEL,
				// 安装级稳定 id 的占位值。expo-updates 的 setUpdateRequestHeadersOverride
				// 只能覆盖内嵌配置里已声明的 key（不能凭空新增），且空值会被部分
				// HTTP 栈丢弃，因此这里预置一个非空占位值；客户端启动时会把真实
				// installation uuid 写进来（见 src/lib/services/updateTelemetry.ts），
				// 服务端对占位值直接忽略（见 apps/update-server api_insights.go）。
				'x-bbplayer-installation-id': 'bbplayer-unset',
			},
		},
	}
}
