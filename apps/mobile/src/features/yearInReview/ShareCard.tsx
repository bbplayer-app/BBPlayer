import { LinearGradient } from 'expo-linear-gradient'
import type { RefObject } from 'react'
import { StyleSheet, View } from 'react-native'
import { Text } from 'react-native-paper'
import ViewShot, { type ViewShotRef } from 'react-native-view-shot'

import { listenerPersona, type YearInReview } from '@/lib/yearInReview/stats'

import { formatListenTime, makeStyles, usePalette } from './palette'
import { useDisplayTitle } from './titleMode'

/** 分享卡：大字总时长 + 前三首歌名（按封面页选的方式显示）+ 年度 UP 主 */
export function ShareCard({
	data,
	viewShotRef,
}: {
	data: YearInReview
	viewShotRef: RefObject<ViewShotRef | null>
}) {
	const styles = useStyles()
	const palette = usePalette()

	const time = formatListenTime(data.totalDuration)
	const getTitle = useDisplayTitle()
	const topArtists = data.topArtists.slice(0, 3).map((artist) => artist.name)
	const persona = listenerPersona(data.hourly)

	return (
		<ViewShot
			ref={viewShotRef}
			options={{ format: 'png', quality: 1 }}
			style={styles.card}
		>
			<LinearGradient
				colors={[palette.tertiary, palette.primaryContainer, palette.deep]}
				locations={[0, 0.45, 1]}
				start={{ x: 1, y: 0 }}
				end={{ x: 0, y: 1 }}
				style={StyleSheet.absoluteFill}
			/>
			<View style={styles.header}>
				<Text style={styles.brand}>BBPlayer</Text>
				<Text style={styles.brand}>{data.year}</Text>
			</View>
			<View style={styles.bigRow}>
				<Text style={styles.bigNumber}>{time.value}</Text>
				<Text style={styles.bigUnit}>{time.unit}</Text>
			</View>
			<Text style={styles.subtitle}>我的年度听歌报告</Text>

			<View style={styles.spacerSmall} />

			<View style={styles.facts}>
				<View style={styles.fact}>
					<Text style={styles.factValue}>{persona.label}</Text>
					<Text style={styles.factLabel}>{persona.range}</Text>
				</View>
				<View style={styles.fact}>
					<Text style={styles.factValue}>{`${data.activeDays} 天`}</Text>
					<Text style={styles.factLabel}>{`${data.playCount} 次播放`}</Text>
				</View>
			</View>

			<View style={styles.spacer} />

			<Text style={styles.label}>年度歌曲</Text>
			<View style={styles.songs}>
				{data.topTracks.slice(0, 3).map((track, i) => {
					const title = getTitle(track.title)

					return (
						<View
							key={track.trackId}
							style={styles.songRow}
						>
							<Text style={styles.songRank}>{i + 1}</Text>
							<View style={styles.flex}>
								<Text
									style={
										title.cleaned ? styles.songTitle : styles.songTitleLong
									}
									numberOfLines={title.cleaned ? 1 : 2}
								>
									{title.text}
								</Text>
								<Text
									style={styles.songArtist}
									numberOfLines={1}
								>
									{track.artistName ?? ''}
								</Text>
							</View>
						</View>
					)
				})}
			</View>

			{topArtists.length > 0 && (
				<View style={styles.footer}>
					<Text style={styles.label}>年度 UP 主</Text>
					{/* 名字整个换行，不在名字中间断开，也不会留下行尾的分隔点 */}
					<View style={styles.artistRow}>
						{topArtists.map((name) => (
							<Text
								key={name}
								style={styles.footerText}
								numberOfLines={1}
							>
								{name}
							</Text>
						))}
					</View>
				</View>
			)}
		</ViewShot>
	)
}

const useStyles = makeStyles((palette) =>
	StyleSheet.create({
		card: {
			width: 340,
			// 内容多（完整标题、UP 主换行）时卡片跟着长高，不把底部留白挤掉
			minHeight: 515,
			borderRadius: 28,
			overflow: 'hidden',
			padding: 22,
			backgroundColor: palette.primaryContainer,
		},
		header: { flexDirection: 'row', justifyContent: 'space-between' },
		brand: { color: 'rgba(255,255,255,0.85)', fontSize: 13, fontWeight: '700' },
		bigRow: {
			flexDirection: 'row',
			alignItems: 'flex-end',
			gap: 6,
			marginTop: 18,
		},
		bigNumber: {
			color: '#fff',
			fontSize: 76,
			lineHeight: 80,
			fontWeight: '800',
			letterSpacing: -2,
		},
		bigUnit: {
			color: '#fff',
			fontSize: 20,
			fontWeight: '700',
			marginBottom: 12,
		},
		subtitle: { color: 'rgba(255,255,255,0.8)', fontSize: 14 },
		spacer: { flex: 1, minHeight: 18 },
		spacerSmall: { flex: 1, minHeight: 14 },
		facts: {
			flexDirection: 'row',
			gap: 12,
			paddingVertical: 12,
			borderTopWidth: StyleSheet.hairlineWidth,
			borderBottomWidth: StyleSheet.hairlineWidth,
			borderColor: 'rgba(255,255,255,0.3)',
		},
		fact: { flex: 1, gap: 2 },
		factValue: { color: '#fff', fontSize: 17, fontWeight: '800' },
		factLabel: { color: 'rgba(255,255,255,0.7)', fontSize: 11 },
		label: { color: 'rgba(255,255,255,0.7)', fontSize: 12, marginBottom: 8 },
		songs: { gap: 12 },
		songRow: { flexDirection: 'row', gap: 10 },
		songRank: {
			color: palette.primary,
			fontSize: 20,
			fontWeight: '800',
			width: 16,
		},
		flex: { flex: 1, minWidth: 0 },
		songTitle: {
			color: '#fff',
			fontSize: 22,
			lineHeight: 28,
			fontWeight: '800',
		},
		songTitleLong: {
			color: '#fff',
			fontSize: 15,
			lineHeight: 20,
			fontWeight: '700',
		},
		songArtist: { color: 'rgba(255,255,255,0.7)', fontSize: 12, marginTop: 2 },
		footer: {
			marginTop: 16,
			paddingTop: 12,
			borderTopWidth: StyleSheet.hairlineWidth,
			borderTopColor: 'rgba(255,255,255,0.3)',
		},
		artistRow: {
			flexDirection: 'row',
			flexWrap: 'wrap',
			columnGap: 16,
			rowGap: 2,
		},
		footerText: {
			color: '#fff',
			fontSize: 14,
			fontWeight: '600',
			lineHeight: 22,
		},
	}),
)
