import {
	BilibiliGarbBenefitResponse,
	BilibiliGarbSuitDetailResponse,
} from './garb'

/**
 * 获取音频流入参（dash）
 */
interface BilibiliAudioStreamParams {
	bvid: string
	cid: number
	audioQuality: number
	enableDolby: boolean
	enableHiRes: boolean
}

/**
 * 获取音频流（dash）返回值
 */
interface BilibiliAudioStreamItem {
	id: number
	baseUrl: string
	backupUrl: string[]
	base_url?: string
	backup_url?: string[]
}

interface BilibiliAudioStreamResponse {
	durl?: [
		{
			order: number // 恒为 1
			url: string
			backup_url: string[]
		},
	]
	dash?: {
		audio: BilibiliAudioStreamItem[] | null
		dolby?: {
			type: number
			audio: BilibiliAudioStreamItem[] | null
		} | null
		flac?: {
			display: boolean
			audio: BilibiliAudioStreamItem | null
		} | null
	}
	volume?:
		| {
				measured_i: number
				target_i: number
				multi_scene_args: {
					high_dynamic_target_i: '-24'
					normal_target_i: '-14'
					undersized_target_i: '-28'
				}
		  }
		| undefined
}

/**
 * 历史记录获得的视频信息
 */
interface BilibiliHistoryVideo {
	aid: number
	bvid: string
	title: string
	pic: string
	pubdate: number
	owner: {
		name: string
		mid: number
		face: string
	}
	duration: number
}

/**
 * 通过details接口获取的视频完整信息
 */
interface BilibiliVideoDetails {
	aid: number
	bvid: string
	title: string
	pic: string
	pubdate: number
	duration: number
	desc: string
	owner: {
		name: string
		mid: number
		face: string
	}
	cid: number
	pages: BilibiliVideoDetailsPage[]
	ugc_season?: BilibiliUgcSeason | null
}

interface BilibiliUgcSeason {
	id: number
	title: string
	intro?: string
	sections: {
		season_id: number
		id: number
		title: string
		episodes: {
			arc: {
				aid: number
				bvid: string
				title: string
			}
			page?: {
				cid: number
				part: string
			}
		}[]
	}[]
}

/**
 * bilibili 视频详情接口获取到的 pages 字段
 */
interface BilibiliVideoDetailsPage {
	part: string
	duration: number
	cid: number
}

/**
 * 收藏夹信息
 */
interface BilibiliPlaylist {
	id: number
	title: string
	media_count: number
	fav_state: number // 目标 id 是否存在于收藏夹中：0：不存在；1：存在（当未提供 rid 时始终为 0）
}

/**
 * 搜索结果视频信息
 */
interface BilibiliSearchVideo {
	type: string // 搜索结果类型，视频为 video；search_type=video 时也可能返回 ketang（B站课堂）
	aid: number
	bvid: string
	title: string
	pic: string
	author: string
	duration: string // MM:SS（MM 可以超过 60min）
	senddate: number
	mid: number
	typeid: string // 分区 id，接口返回的是字符串（如 "130"）
}

/**
 * 搜索结果UP主信息
 */
interface BilibiliSearchUser {
	type: 'bili_user'
	mid: number
	uname: string
	usign: string
	fans: number
	videos: number
	upic: string
	verify_info?: string
	level: number
	gender?: number
	is_upuser?: number
	is_live?: number
	room_id?: number
}

/**
 * 热门搜索信息
 */
interface BilibiliHotSearch {
	keyword: string
	show_name: string
}

/**
 * 用户详细信息
 */
interface BilibiliUserInfo {
	mid: number
	name: string
	face: string
	sign: string
}

/**
 * B 站导航信息（登录态与大会员状态）
 */
export interface BilibiliNavInfo {
	isLogin: boolean
	vipStatus?: number
	vipType?: number
	vip?: { status?: number; type?: number } | null
}

/**
 * 收藏夹内容项
 */
interface BilibiliFavoriteListContent {
	id: number
	bvid: string
	upper: {
		mid: number
		name: string
		face: string
	}
	title: string
	cover: string
	duration: number
	pubdate: number
	page: number // 分P数量
	type: number // 2：视频稿件 12：音频 21：视频合集
	attr: number // 失效	0: 正常；9: up自己删除；1: 其他原因删除
}

/**
 * 收藏夹内容列表
 */
interface BilibiliFavoriteListContents {
	info: {
		id: number
		title: string
		cover: string
		media_count: number
		intro: string
		upper: {
			name: string
			face: string
			mid: number
		}
	} | null
	medias: BilibiliFavoriteListContent[] | null
	has_more: boolean
	ttl: number
}

/**
 * 收藏夹所有内容（仅ID）
 */
type BilibiliFavoriteListAllContents = {
	id: number
	bvid: string
	type: number // 2：视频稿件 12：音频 21：视频合集
}[]

/**
 * 追更合集/收藏夹列表中的单项数据
 */
interface BilibiliCollection {
	id: number
	title: string
	cover: string
	upper: {
		mid: number
		name: string
		// face: string 恒为空
	}
	media_count: number
	ctime: number // 创建时间
	intro: string
	attr: number // 在不转换成 8-bit 的情况下，可能会有值：22 关注的别人收藏夹 0 追更视频合集 1 已失效（应通过 state 来区分）
	state: 0 | 1 // 0: 正常；1:收藏夹已失效
}

/**
 * 追更合集/收藏夹内容
 */
interface BilibiliCollectionContent {
	info: {
		id: number
		season_type: number // 未知
		title: string
		cover: string
		media_count: number
		intro: string
		upper: {
			name: string
			mid: number
		}
	}
	medias: {
		id: number // avid
		bvid: string
		title: string
		cover: string
		intro: string
		duration: number
		pubtime: number
		upper: {
			mid: number
			name: string
		}
	}
}

/**
 * 合集详情信息
 */
interface BilibiliCollectionInfo {
	id: number
	season_type: number // wtf
	title: string
	cover: string
	upper: {
		mid: number
		name: string
	}
	cnt_info: {
		collect: number
		play: number
		danmaku: number
	}
	media_count: number
	intro: string
}

/**
 * 合集内单个内容
 */
interface BilibiliMediaItemInCollection {
	id: number
	title: string
	cover: string
	duration: number
	pubtime: number
	bvid: string
	upper: {
		mid: number
		name: string
	}
	cnt_info: {
		collect: number
		play: number
		danmaku: number
	}
}

/**
 * /x/space/fav/season/list
 * 合集内容
 */
interface BilibiliCollectionAllContents {
	info: BilibiliCollectionInfo
	medias: BilibiliMediaItemInCollection[] | null
}

interface BilibiliSeriesMetadata {
	meta: {
		series_id: number
		mid: number
		name: string
		description: string
		total: number
	}
}

interface BilibiliSeriesArchives {
	page: { num: number; size: number; total: number }
	archives:
		| {
				aid: number
				bvid: string
				title: string
				pic: string
				duration: number
				pubdate: number
				upMid: number
		  }[]
		| null
}

/**
 * 分 p 视频数据
 */
interface BilibiliMultipageVideo {
	cid: number
	page: number
	part: string
	duration: number
	first_frame: string
}

/**
 * 添加/删除一个视频到收藏夹的响应
 */
interface BilibiliDealFavoriteForOneVideoResponse {
	prompt: boolean
	ga_data: unknown
	toast_msg: string
	success_num: number
}

/**
 * 用户上传内容接口返回
 */
interface BilibiliUserUploadedVideosResponse {
	page: {
		pn: number
		ps: number
		count: number
	}
	list: {
		vlist: {
			aid: number
			bvid: string
			title: string
			pic: string
			created: number
			length: string // MM:SS
			author: string // 不一定是所查询的 up 主本人，因为存在合作视频
		}[]
	}
}

type BilibiliUserUploadedVideosOrder = 'pubdate' | 'click' | 'stow'

interface BilibiliSpaceCollectionArchive {
	aid: number
	bvid: string
	ctime: number
	duration: number
	pic: string
	pubdate: number
	state: number
	title: string
	stat?: {
		view: number
	}
}

interface BilibiliSpaceCollectionMeta {
	cover: string
	description: string
	mid: number
	name: string
	season_id?: number
	series_id?: number
	title?: string
	total: number
}

interface BilibiliSpaceCollectionItem {
	archives: BilibiliSpaceCollectionArchive[]
	meta: BilibiliSpaceCollectionMeta
	recent_aids: number[]
}

interface BilibiliSpaceCollectionsResponse {
	items_lists: {
		page: {
			page_num: number
			page_size: number
			total: number
		}
		seasons_list: BilibiliSpaceCollectionItem[]
		series_list: BilibiliSpaceCollectionItem[]
	}
}

enum BilibiliQrCodeLoginStatus {
	QRCODE_LOGIN_STATUS_WAIT = 86101, // 等待扫码
	QRCODE_LOGIN_STATUS_SCANNED_BUT_NOT_CONFIRMED = 86090, // 扫码但未确认
	QRCODE_LOGIN_STATUS_SUCCESS = 0, // 扫码成功
	QRCODE_LOGIN_STATUS_QRCODE_EXPIRED = 86038, // 二维码已过期
}

/**
 * 手机号登录 - 获取验证码图形验证信息
 */
interface BilibiliCaptchaTokenData {
	token: string
	geetest: {
		gt: string
		challenge: string
	}
	tencent: {
		appid: string
	}
}

/**
 * 手机号登录 - 发送短信验证码结果
 */
interface BilibiliSmsSendData {
	captcha_key: string
}

/**
 * 手机号登录 - 登录结果
 */
interface BilibiliSmsLoginData {
	status: number
	message: string
	url: string
	mid: number
	access_token: string
	refresh_token: string
	expires_in: number
	token_info: {
		mid: number
		access_token: string
		refresh_token: string
		expires_in: number
	} | null
}

/**
 * 搜索建议
 */
interface BilibiliSearchSuggestionItem {
	term: string
	value: string
	ref: number
	name: string
	spid: number
	type: string
}

export interface BilibiliSubtitleTrack {
	id: number
	id_str?: string
	lan: string
	lan_doc: string
	subtitle_url: string
	ai_type?: number
	ai_status?: number
}

export interface BilibiliSubtitleBody {
	body: { from: number; to: number; content: string }[]
}

interface BilibiliWebPlayerInfo {
	subtitle?: { subtitles?: BilibiliSubtitleTrack[]; login_mid?: number }

	view_points?: { type?: number; from: number; to: number; content: string }[]
	bgm_info?: {
		music_id: number
		music_title: string
		jump_url: string
	}
}

interface BilibiliToViewVideoList {
	count: number
	list: {
		aid: number
		bvid: string
		count: number // 分 p 数
		pubdate: number
		owner: {
			mid: number
			name: string
			face: string
		}
		cid: number
		title: string
		duration: number
		pic: string
		progress: number
	}[]
}

/**
 * 评论区用户信息
 */
interface BilibiliCommentMember {
	mid: string
	uname: string
	sex: string
	sign: string
	avatar: string
	rank: string
	level_info: {
		current_level: number
	}
}

/**
 * 评论内容
 */
interface BilibiliCommentEmote {
	id: number
	package_id: number
	state: number
	type: number
	attr: number
	text: string
	url: string
	meta?: {
		size?: number
	}
	mtime: number
	jump_title?: string
}

interface BilibiliCommentContent {
	message: string
	plat: number
	device: string
	members: unknown[]
	emote?: Record<string, BilibiliCommentEmote>
	jump_url: Record<string, unknown>
	max_line: number
	pictures?: {
		img_src: string
		img_width: number
		img_height: number
		img_size: number
	}[]
}

/**
 * 单条评论信息
 */
interface BilibiliCommentItem {
	rpid: number
	oid: number
	type: number
	mid: number
	root: number
	parent: number
	dialog: number
	count: number
	rcount: number
	state: number
	fansgrade: number
	attr: number
	ctime: number
	rpid_str: string
	root_str: string
	parent_str: string
	like: number
	action: number
	member: BilibiliCommentMember
	content: BilibiliCommentContent
	replies: BilibiliCommentItem[] | null
	assist: number
	folder: {
		has_folded: boolean
		is_folded: boolean
		rule: string
	}
	invisible: boolean
}

/**
 * 获取评论区列表返回值
 */
interface BilibiliCommentsResponse {
	cursor: {
		is_begin: boolean
		prev: number
		next: number
		is_end: boolean
		mode: number
		show_header: number
		all_count: number
		support_mode: number[]
		name: string
	}
	replies: BilibiliCommentItem[] | null
	top_replies?: BilibiliCommentItem[] | null
	top: {
		upper: BilibiliCommentItem | null
		admin: BilibiliCommentItem | null
	}
}

/**
 * 获取楼中楼（子评论）返回值
 */
interface BilibiliReplyCommentsResponse {
	page: {
		num: number
		size: number
		count: number
	}
	replies: BilibiliCommentItem[] | null
	root: BilibiliCommentItem
}

/**
 * 单条弹幕数据（项目内使用）
 */

// ============================================================
// Garb 装扮 API 返回类型（仅声明 API raw 形状，不做任何解析）
// ============================================================

/** 搜索 API 返回的单个项目 */
interface BilibiliGarbSearchItem {
	item_id: number
	name: string
	part_id: number
	properties: {
		dlc_act_id?: string
		dlc_lottery_id?: string
		image_cover?: string
		image_cover_long?: string
		fan_share_image?: string
	}
}

/** 搜索 API 返回 */
interface BilibiliGarbSearchResponse {
	list: BilibiliGarbSearchItem[] | null
	pn: number
	ps: number
	total: number
}

/** asset_bag 卡牌条目 */
interface BilibiliGarbAssetBagItem {
	item_type: number
	card_item?: {
		card_type_id?: number | string
		card_name?: string
		card_img?: string
		card_type?: number
		video_list?: string[] | null
		card_scarcity?: number
	}
}

/** asset_bag 奖励条目 (collect_list) */
interface BilibiliGarbCollectEntry {
	redeem_item_type: number
	redeem_item_id: string
	redeem_item_name: string
	redeem_item_image?: string
	require_item_amount?: number
	card_item?: {
		card_asset_info?: {
			card_item?: {
				card_type_id?: number | string
				card_name?: string
				card_img?: string
				card_type?: number
				video_list?: string[] | null
			}
		}
	}
}

/** asset_bag API 返回 */
interface BilibiliGarbAssetBagResponse {
	item_list?: BilibiliGarbAssetBagItem[]
	collect_list?: BilibiliGarbCollectEntry[]
}

export type {
	BilibiliAudioStreamParams,
	BilibiliAudioStreamResponse,
	BilibiliCaptchaTokenData,
	BilibiliCollection,
	BilibiliCollectionAllContents,
	BilibiliSeriesMetadata,
	BilibiliSeriesArchives,
	BilibiliCollectionContent,
	BilibiliCollectionInfo,
	BilibiliCommentContent,
	BilibiliCommentEmote,
	BilibiliCommentItem,
	BilibiliCommentMember,
	BilibiliCommentsResponse,
	BilibiliDealFavoriteForOneVideoResponse,
	BilibiliFavoriteListAllContents,
	BilibiliFavoriteListContent,
	BilibiliFavoriteListContents,
	BilibiliGarbAssetBagItem,
	BilibiliGarbAssetBagResponse,
	BilibiliGarbBenefitResponse,
	BilibiliGarbCollectEntry,
	BilibiliGarbSearchItem,
	BilibiliGarbSearchResponse,
	BilibiliGarbSuitDetailResponse,
	BilibiliHistoryVideo,
	BilibiliHotSearch,
	BilibiliMediaItemInCollection,
	BilibiliMultipageVideo,
	BilibiliPlaylist,
	BilibiliReplyCommentsResponse,
	BilibiliSearchSuggestionItem,
	BilibiliSearchVideo,
	BilibiliSearchUser,
	BilibiliSmsLoginData,
	BilibiliSmsSendData,
	BilibiliToViewVideoList,
	BilibiliUserInfo,
	BilibiliUserUploadedVideosResponse,
	BilibiliUserUploadedVideosOrder,
	BilibiliVideoDetails,
	BilibiliUgcSeason,
	BilibiliSpaceCollectionArchive,
	BilibiliSpaceCollectionMeta,
	BilibiliSpaceCollectionItem,
	BilibiliSpaceCollectionsResponse,
	BilibiliWebPlayerInfo,
}

export { BilibiliQrCodeLoginStatus }

export type * from './garb'

/** 当前登录账号与目标 UP 主的关系。 */
export interface BilibiliUserRelation {
	mid: number
	attribute: number
}

export interface BilibiliFollowingProfile {
	mid: number
	uname: string
	face: string
	sign: string
}

export interface BilibiliFollowing
	extends BilibiliUserRelation, BilibiliFollowingProfile {}

export interface BilibiliFollowingsResponse {
	list: BilibiliFollowing[] | null
	total: number
}

export interface BilibiliFollowingGroup {
	tagid: number
	name: string
	count: number
}
