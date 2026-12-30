import { batch, observable } from '@legendapp/state'

interface PlaylistState {
	searching: boolean
	query: string
	selecting: boolean
	selected: Partial<Record<number, boolean>>
	resolving: boolean
	visibleKeys: string[]
	locateKey: string | null
	dragging: { trackIndex: number; trackId: number } | null
	insertAfterIndex: number | null
}

/** 每个歌单路由独享一份交互状态。曲目和分页由 Query 持有。 */
export function createPlaylistStore() {
	const state$ = observable<PlaylistState>({
		searching: false,
		query: '',
		selecting: false,
		selected: {},
		resolving: false,
		visibleKeys: [],
		locateKey: null,
		dragging: null,
		insertAfterIndex: null,
	})

	function enterSelection(id?: number) {
		batch(() => {
			state$.selecting.set(true)

			if (id !== undefined) state$.selected[id].set(true)
		})
	}

	function toggleSelection(id: number) {
		const selected$ = state$.selected[id]

		if (selected$.peek()) selected$.delete()
		else selected$.set(true)
	}

	// 退出、切换搜索范围或卸载后，丢弃仍在等待数据库的批量操作。
	let request = 0

	function cancelSelectionRequest() {
		request++
		state$.resolving.set(false)
	}

	function exitSelection() {
		batch(() => {
			cancelSelectionRequest()
			state$.selecting.set(false)
			state$.selected.set({})
		})
	}

	async function resolveSelection<T>(
		load: () => Promise<T>,
		apply: (result: T) => void,
	) {
		if (state$.resolving.peek() || !state$.selecting.peek()) return

		const token = ++request
		state$.resolving.set(true)

		try {
			const result = await load()

			if (token === request) apply(result)
		} finally {
			if (token === request) state$.resolving.set(false)
		}
	}

	function setQuery(query: string) {
		cancelSelectionRequest()
		state$.query.set(query)
	}

	function onViewableItemsChanged({
		viewableItems,
	}: {
		viewableItems: { item: { uniqueKey: string } }[]
	}) {
		state$.visibleKeys.set(viewableItems.map(({ item }) => item.uniqueKey))
	}

	return {
		state$,
		enterSelection,
		exitSelection,
		toggleSelection,
		setQuery,
		resolveSelection,
		cancelSelectionRequest,
		onViewableItemsChanged,
	}
}

export type PlaylistStore = ReturnType<typeof createPlaylistStore>
