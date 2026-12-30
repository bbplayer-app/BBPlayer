import { queryClient } from '@/lib/config/queryClient'

interface Preview {
	title: string
	cover?: string | null
}

// 只把来源传给路由，预览内容使用音乐库已获取的数据。
export function savePlaylistPreview(key: string, { title, cover }: Preview) {
	queryClient.setQueryData<Preview>(['playlistPreview', key], { title, cover })
}

export function getPlaylistPreview(key: string) {
	return queryClient.getQueryData<Preview>(['playlistPreview', key])
}
