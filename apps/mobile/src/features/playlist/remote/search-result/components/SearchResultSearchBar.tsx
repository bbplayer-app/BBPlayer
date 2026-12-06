import { useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { Searchbar, useTheme } from 'react-native-paper'

interface SearchResultSearchBarProps {
	query: string
	placeholder?: string
	/**
	 * 多选模式下禁用：多选时 usePreventRemove 会拦截 router.replace，
	 * 提交只会退出多选而不会真正搜索
	 */
	disabled?: boolean
	onSubmit: (query: string) => void
}

/**
 * 搜索结果页内的可编辑搜索框。结果页本身以 query 作为路由参数，
 * 没有输入框时用户只能返回上一页重新输入，打错一个字也只能整段重来。
 */
export function SearchResultSearchBar({
	query,
	placeholder = '修改搜索关键词',
	disabled = false,
	onSubmit,
}: SearchResultSearchBarProps) {
	const { colors } = useTheme()
	const [value, setValue] = useState(query)

	const submit = () => {
		const trimmed = value.trim()

		if (!trimmed || disabled) return
		onSubmit(trimmed)
	}

	return (
		<View style={styles.container}>
			<Searchbar
				testID='search-result-query-input'
				mode='bar'
				placeholder={placeholder}
				value={value}
				onChangeText={setValue}
				editable={!disabled}
				onSubmitEditing={submit}
				onIconPress={submit}
				onClearIconPress={() => {
					if (!disabled) setValue('')
				}}
				returnKeyType='search'
				style={[styles.searchbar, { backgroundColor: colors.surfaceVariant }]}
			/>
		</View>
	)
}

const styles = StyleSheet.create({
	container: {
		paddingHorizontal: 16,
		paddingTop: 12,
		paddingBottom: 8,
	},
	searchbar: {
		borderRadius: 9999,
	},
})
