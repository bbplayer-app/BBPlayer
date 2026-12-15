import { Orpheus } from '@bbplayer/orpheus'
import * as parseCookie from 'cookie'
import * as Expo from 'expo'
import { err, ok, type Result } from 'neverthrow'
import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import { immer } from 'zustand/middleware/immer'

import { alert } from '@/components/modals/AlertModal'
import { expoDb } from '@/lib/db/db'
import type { AppState, Settings } from '@/types/core/appStore'
import type { StorageKey } from '@/types/storage'
import log from '@/utils/log'
import { storage, zustandStorage } from '@/utils/mmkv'
import { migrateStartupScreen } from '@/utils/startup-screen'

const logger = log.extend('Store.App')

import toast from '@/utils/toast'

/**
 * 旧版本的播放器背景默认是普通渐变（以及 md3 / streamer 等历史值）。
 * 升级时统一迁移到流体效果，并提示用户可以切回。
 *
 * 仅当存量值明确存在且不是 fluid 时才迁移，避免给从未设置过该字段的用户误报。
 */
function migratePlayerBackgroundToFluid(
	settings: Partial<Settings> | undefined,
): { settings: Partial<Settings> | undefined; migrated: boolean } {
	if (
		typeof settings?.playerBackgroundStyle !== 'string' ||
		settings.playerBackgroundStyle === 'fluid'
	) {
		return { settings, migrated: false }
	}

	toast.info('已自动切换播放器背景到流体效果', {
		description: '如果不喜欢，可在「设置 → 外观与主题」中切换回普通渐变',
	})

	return {
		settings: { ...settings, playerBackgroundStyle: 'fluid' },
		migrated: true,
	}
}

export const parseCookieToObject = (
	cookie?: string,
): Result<Record<string, string>, Error> => {
	if (!cookie?.trim()) {
		return ok({})
	}

	try {
		const cookieObj = parseCookie.parseCookie(cookie)
		const sanitizedObj: Record<string, string> = {}
		let hasInvalidKeys = false

		for (const [key, value] of Object.entries(cookieObj)) {
			if (value === undefined) {
				return err(new Error(`无效的 cookie 字符串：值为 undefined：${value}`))
			}

			const trimmedKey = key.trim()
			const trimmedValue = value.trim()

			if (!trimmedKey) {
				continue
			}

			if (trimmedKey !== key || trimmedValue !== value) {
				hasInvalidKeys = true
			}

			sanitizedObj[trimmedKey] = trimmedValue
		}

		if (hasInvalidKeys) {
			toast.error('检测到 Cookie 包含无效字符（如换行符），已自动修复')
		}

		return ok(sanitizedObj)
	} catch (error) {
		return err(
			new Error(
				`无效的 cookie 字符串: ${error instanceof Error ? error.message : String(error)}`,
			),
		)
	}
}

export const serializeCookieObject = (
	cookieObj: Record<string, string>,
): string => {
	return Object.entries(cookieObj)
		.map(([key, value]) => {
			try {
				return parseCookie.stringifySetCookie({ name: key, value })
			} catch {
				try {
					return parseCookie.stringifySetCookie({
						name: key.trim(),
						value: value.trim(),
					})
				} catch {
					return null
				}
			}
		})
		.filter((item) => item !== null)
		.join('; ')
}

const OLD_KEYS: Record<string, StorageKey> = {
	COOKIE: 'bilibili_cookie',
	SEND_HISTORY: 'send_play_history',
	SENTRY: 'enable_sentry_report',
	DEBUG_LOG: 'enable_debug_log',
	OLD_LYRIC: 'enable_old_school_style_lyric',
	BG_STYLE: 'player_background_style',
	PERSIST_POSITION: 'enable_persist_current_position',
}

export const useAppStore = create<AppState>()(
	persist(
		immer((set, get) => {
			return {
				bilibiliCookie: null,
				bbplayerToken: null,
				settings: {
					defaultPlayerMode: 'music',
					sendPlayHistory: false,
					enableDebugLog: false,
					enableOldSchoolStyleLyric: false,
					playerBackgroundStyle: 'fluid',
					pureWhiteBackground: false,
					nowPlayingBarStyle: 'float',
					lyricSource: 'netease',
					enableVerbatimLyrics: true,
					enableAppleStyleLyrics: true,
					autoHideLyricsControls: true,
					enableDataCollection: true,
					downloadMaxParallelTasks: 1,
					enableMinimalistMode: false,
					allowSimultaneousPlayback: false,
					expandMultiPageOnSync: null,
					hideStarPrompt: false,
				},
				bilibiliUserInfo: null,
				bbplayerAccount: null,

				hasBilibiliCookie: () => {
					const { bilibiliCookie } = get()

					return !!bilibiliCookie && Object.keys(bilibiliCookie).length > 0
				},

				setBilibiliCookie: (cookieString) => {
					const result = parseCookieToObject(cookieString)

					if (result.isErr()) {
						return err(result.error)
					}

					const cookieObj = result.value
					set((state) => {
						state.bilibiliCookie = cookieObj
					})
					Orpheus.setBilibiliCookie(serializeCookieObject(cookieObj))
					logger.info('player.cookie.set')

					return ok(undefined)
				},

				updateBilibiliCookie: (updates) => {
					const currentCookie = get().bilibiliCookie ?? {}
					const newCookie = { ...currentCookie, ...updates }

					set((state) => {
						state.bilibiliCookie = newCookie
					})
					Orpheus.setBilibiliCookie(serializeCookieObject(newCookie))
					logger.info('player.cookie.updated')

					return ok(undefined)
				},

				clearBilibiliCookie: () => {
					set((state) => {
						state.bilibiliCookie = null
						state.bilibiliUserInfo = null
					})
				},

				setBilibiliUserInfo: (info) => {
					set((state) => {
						state.bilibiliUserInfo = info
					})
				},

				setBbplayerToken: (token) => {
					set((state) => {
						state.bbplayerToken = token
					})
				},

				setBBPlayerAccount: (account) => {
					set((state) => {
						state.bbplayerAccount = account
					})
				},

				clearBbplayerToken: () => {
					set((state) => {
						state.bbplayerToken = null
					})
				},

				clearBBPlayerAccount: () => {
					set((state) => {
						state.bbplayerToken = null
						state.bbplayerAccount = null
					})
				},

				setSettings: (updates) => {
					set((state) => {
						Object.assign(state.settings, updates)
					})

					if (updates.downloadMaxParallelTasks !== undefined) {
						void Orpheus.setDownloadMaxParallelTasks(
							updates.downloadMaxParallelTasks,
						)
					}

					if (updates.allowSimultaneousPlayback !== undefined) {
						Orpheus.setAllowSimultaneousPlayback(
							updates.allowSimultaneousPlayback,
						).catch((e) => {
							logger.warning('player.simultaneous_playback.set_failed', {}, e)
						})
					}
				},

				setEnableDataCollection: (value: boolean) => {
					set((state) => {
						state.settings.enableDataCollection = value
					})

					alert(
						'重启？',
						'切换隐私设置后，需要重启应用才能完全生效。',
						[
							{ text: '取消' },
							{
								text: '确定',
								onPress: () => {
									expoDb.closeSync()
									void Expo.reloadAppAsync()
								},
							},
						],
						{ cancelable: true },
					)
				},

				setEnableDebugLog: (value) => {
					set((state) => {
						state.settings.enableDebugLog = value
					})

					log.setSeverity(value ? 'debug' : 'info')
				},
			}
		}),
		{
			name: 'app-storage',
			storage: createJSONStorage(() => zustandStorage),
			version: 6,

			partialize: (state) => ({
				bilibiliCookie: state.bilibiliCookie,
				bilibiliUserInfo: state.bilibiliUserInfo,
				bbplayerToken: state.bbplayerToken,
				bbplayerAccount: state.bbplayerAccount,
				settings: state.settings,
			}),

			migrate: (persistedState, version) => {
				const state = persistedState as Partial<Omit<AppState, 'settings'>> & {
					settings?: Partial<Settings> & {
						enableSpectrumVisualizer?: boolean
						startupScreen?: unknown
					}
				}

				let migratedState = state

				if (version < 2) {
					migratedState = {
						...migratedState,
						bbplayerToken: null,
						bbplayerAccount: null,
					}
				}

				if (version < 3) {
					migratedState = {
						...migratedState,
						settings: {
							...migratedState.settings,
							enableSpectrumVisualizer:
								migratedState.settings?.enableSpectrumVisualizer ?? false,
						},
					}
				}

				if (version < 4) {
					const legacySettings = migratedState.settings
					Orpheus.isSpectrumVisualizerEnabled =
						legacySettings?.enableSpectrumVisualizer ?? false

					if (legacySettings) {
						const settings = { ...legacySettings }
						delete settings.enableSpectrumVisualizer
						migratedState = { ...migratedState, settings }
					}
				}

				if (version < 5) {
					migrateStartupScreen(migratedState.settings?.startupScreen)
					const settings = { ...migratedState.settings }
					delete settings.startupScreen
					migratedState = { ...migratedState, settings }
				}

				if (version < 6) {
					// 旧版本默认使用普通渐变；升级后自动迁移到流体效果并提示用户。
					const { settings } = migratePlayerBackgroundToFluid(
						migratedState.settings,
					)

					migratedState = { ...migratedState, settings }
				}

				return migratedState
			},

			merge: (persistedState, currentState) => {
				if (persistedState) {
					const typedPersistedState = persistedState as AppState

					// @ts-expect-error -- handling migration of old keys
					// oxlint-disable-next-line @typescript-eslint/no-unsafe-assignment
					const oldSentry = typedPersistedState.settings.enableSentryReport
					// @ts-expect-error -- handling migration of old keys
					// oxlint-disable-next-line @typescript-eslint/no-unsafe-assignment
					const oldAnalytics = typedPersistedState.settings.enableAnalytics

					const mergedState = {
						...currentState,
						...typedPersistedState,
						settings: {
							...currentState.settings,
							...typedPersistedState.settings,
						},
					}

					if (oldSentry === false || oldAnalytics === false) {
						mergedState.settings.enableDataCollection = false
					}

					// @ts-expect-error -- cleanup
					delete mergedState.settings.enableSentryReport
					// @ts-expect-error -- cleanup
					delete mergedState.settings.enableAnalytics

					return mergedState
				}

				// Note: Migration logic is kept within merge to handle one-time transfer from old MMKV keys.
				// This runs only once when app-storage is missing.
				logger.info('settings.migration.started')
				let hasOldData = false
				const migratedState = { ...currentState }

				try {
					const oldCookieStr = storage.getString('bilibili_cookie')

					if (oldCookieStr) {
						const cookieResult = parseCookieToObject(oldCookieStr)

						if (cookieResult.isOk()) {
							migratedState.bilibiliCookie = cookieResult.value
							hasOldData = true
						}
					}

					const oldToken = storage.getString('bbplayer_jwt')

					if (oldToken) {
						migratedState.bbplayerToken = oldToken
						hasOldData = true
						storage.remove('bbplayer_jwt')
					}
				} catch (e) {
					logger.error('settings.migration.account_failed', {}, e)
				}

				const migratedSettings = { ...currentState.settings }
				let hasOldSettings = false

				try {
					const checkAndSet = (
						key: StorageKey,
						settingName: keyof Settings,
						type: 'boolean' | 'string' | 'number',
					) => {
						let value

						switch (type) {
							case 'boolean':
								// @ts-expect-error -- ts 无法理解这里
								value = storage.getBoolean(key)
								break
							case 'string':
								// @ts-expect-error -- ts 无法理解这里
								value = storage.getString(key)
								break
							case 'number':
								// @ts-expect-error -- ts 无法理解这里
								value = storage.getNumber(key)
								break
							default:
								break
						}

						if (value !== undefined && value !== null) {
							// @ts-expect-error -- ts 无法理解这里
							migratedSettings[settingName] = value
							hasOldSettings = true
						}
					}

					checkAndSet(OLD_KEYS.SEND_HISTORY, 'sendPlayHistory', 'boolean')
					checkAndSet(OLD_KEYS.DEBUG_LOG, 'enableDebugLog', 'boolean')
					checkAndSet(
						OLD_KEYS.OLD_LYRIC,
						'enableOldSchoolStyleLyric',
						'boolean',
					)
					checkAndSet(OLD_KEYS.BG_STYLE, 'playerBackgroundStyle', 'string')

					const { migrated: bgStyleMigrated } =
						migratePlayerBackgroundToFluid(migratedSettings)

					if (bgStyleMigrated) {
						migratedSettings.playerBackgroundStyle = 'fluid'
						hasOldSettings = true
					}
				} catch (e) {
					logger.error('settings.migration.failed', {}, e)
				}

				if (hasOldSettings) {
					migratedState.settings = migratedSettings
					hasOldData = true
				}

				if (!hasOldData) {
					logger.info('settings.migration.defaults')

					return currentState
				}

				logger.info('settings.migration.completed')

				return migratedState
			},
		},
	),
)

export default useAppStore
