// B 站视频标题常带【翻唱】、（完整版）、｜后面的宣传语等，年终总结里只想展示歌名本身。

const BRACKET_PAIRS: [string, string][] = [
	['【', '】'],
	['[', ']'],
	['〖', '〗'],
	['「', '」'],
	['『', '』'],
	['(', ')'],
	['（', '）'],
	['《', '》'],
]

// 竖线、破折号之后通常是宣传语或补充说明
const TAIL_SEPARATORS = /\s*(?:[|｜]|——|--|\s-\s|\s\/\s|\s[·・]\s|～|~).*$/u

// 括号里出现这些词时整段去掉；书名号里的通常就是歌名，单独处理
const NOISE_WORDS =
	/翻唱|原创|cover|完整版|高音质|无损|伴奏|歌词|字幕|MV|PV|官方|live|现场|钢琴|吉他|纯音乐|循环|合集|版|ver\.?|feat\.?|ft\./iu

const FEAT_SUFFIX = /\s*(?:feat\.?|ft\.?|cv[.:：]?)\s.*$/iu

const escapeRegExp = (char: string) => char.replace(/[[\]()\\]/gu, '\\$&')

function stripBrackets(input: string): string {
	let text = input

	for (const [open, close] of BRACKET_PAIRS) {
		if (open === '《') continue

		const o = escapeRegExp(open)
		const c = escapeRegExp(close)
		const pattern = new RegExp(`${o}[^${o}${c}]*${c}`, 'gu')

		text = text.replace(pattern, (segment) =>
			open === '【' || open === '[' || NOISE_WORDS.test(segment)
				? ' '
				: segment,
		)
	}

	return text
}

/**
 * 把 B 站视频标题清洗成较短的歌名。清洗结果不可信（太短或为空）时返回 null，
 * 调用方应退回原标题。
 */
export function cleanTrackTitle(title: string): string | null {
	const original = title.trim()

	if (!original) return null

	// 标题里出现书名号时，书名号里的内容基本就是歌名
	const quoted = /《([^《》]{1,30})》/u.exec(original)

	if (quoted?.[1]?.trim()) return quoted[1].trim()

	// 日文标题常用「」『』包住歌名，比如【中字】「迷星叫」
	const cornered = /[「『]([^「」『』]{1,30})[」』]/u.exec(original)

	if (cornered?.[1]?.trim())
		return cleanTrackTitle(cornered[1]) ?? cornered[1].trim()

	let text = stripBrackets(original)
	text = text.replace(TAIL_SEPARATORS, '')
	text = text.replace(FEAT_SUFFIX, '')
	text = text.replace(/\s+/gu, ' ').trim()
	text = text.replace(/^[\s·・:：,，、-]+|[\s·・:：,，、-]+$/gu, '')

	if (text.length < 1 || text.length > 24) return null

	return text
}

/** 拿到适合大字展示的标题：能清洗就用短标题，否则用原标题。 */
export function displayTitle(title: string): {
	text: string
	cleaned: boolean
} {
	const cleaned = cleanTrackTitle(title)

	return cleaned && cleaned !== title
		? { text: cleaned, cleaned: true }
		: { text: title, cleaned: false }
}
