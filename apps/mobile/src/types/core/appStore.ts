import type { Result } from 'neverthrow'

interface Settings {
	defaultPlayerMode: 'music' | 'podcast'
	podcastSubtitleLanguage?: string
	sendPlayHistory: boolean
	enableDebugLog: boolean
	enableOldSchoolStyleLyric: boolean
	playerBackgroundStyle: 'gradient' | 'fluid'
	pureWhiteBackground: boolean
	nowPlayingBarStyle: 'float' | 'bottom'
	lyricSource: 'auto' | 'netease' | 'qqmusic' | 'kugou'
	enableVerbatimLyrics: boolean
	enableAppleStyleLyrics: boolean // 实验性，仅 Android
	autoHideLyricsControls: boolean // 沉浸式歌词：歌词页一段时间无操作后隐藏控件、标题栏和状态栏
	keepLyricsScreenAwake: boolean
	enableDataCollection: boolean
	downloadMaxParallelTasks: number
	enableMinimalistMode: boolean
	allowSimultaneousPlayback: boolean
	expandMultiPageOnSync: boolean | null // null = 用户尚未选择过（首次同步时询问）
	hideStarPrompt: boolean // 用户是否点击过「不再显示」Star 提示
}

interface BilibiliUserSummary {
	mid?: number
	name?: string
	face?: string
	cachedAt?: number
}

interface BBPlayerAccount {
	id: string
	username: string
	name: string
	face?: string | null
}

interface AppState {
	bilibiliCookie: Record<string, string> | null
	bilibiliUserInfo: BilibiliUserSummary | null
	bbplayerToken: string | null
	bbplayerAccount: BBPlayerAccount | null
	settings: Settings

	// Cookies
	hasBilibiliCookie: () => boolean
	setBilibiliCookie: (cookieString: string) => Result<void, Error>
	updateBilibiliCookie: (updates: Record<string, string>) => Result<void, Error>
	clearBilibiliCookie: () => void
	setBilibiliUserInfo: (info: BilibiliUserSummary | null) => void

	// Auth
	setBbplayerToken: (token: string) => void
	setBBPlayerAccount: (account: BBPlayerAccount | null) => void
	clearBbplayerToken: () => void
	clearBBPlayerAccount: () => void

	// Settings
	setSettings: (updates: Partial<Settings>) => void

	setEnableDebugLog: (value: boolean) => void
	setEnableDataCollection: (value: boolean) => void
}

export type { AppState, BBPlayerAccount, BilibiliUserSummary, Settings }
