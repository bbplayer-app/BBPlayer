import * as Application from 'expo-application'
import * as Updates from 'expo-updates'

const updateTime = Updates.createdAt
	? `${Updates.createdAt.getFullYear()}-${Updates.createdAt.getMonth() + 1}-${Updates.createdAt.getDate()}`
	: ''

/** 原生版本号，加上热更新 ID 与发布日期（若有） */
export const appVersionText = `v${Application.nativeApplicationVersion}:${Application.nativeBuildVersion}${
	Updates.updateId
		? ` hotfix-${Updates.updateId.slice(0, 7)}-${updateTime}`
		: ''
}`
