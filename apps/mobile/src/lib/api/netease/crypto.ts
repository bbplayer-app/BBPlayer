/* oxlint-disable @typescript-eslint/no-unsafe-return */
/* 这些代码从 https://github.com/nooblong/NeteaseCloudMusicApiBackup/ 抄的，能别动就别动！！！！ */
import forge from 'node-forge'

const iv = '0102030405060708'
const presetKey = '0CoJUm6Qyw8W8jud'
const linuxapiKey = 'rFgB&h#%2?^eDg:Q'
const base62 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

const publicKey = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDgtQn2JZ34ZC28NWYpAUd98iZ37BUrX/aKzmFbt7clFSs6sXqHauqKWqdtLkF2KexO40H1YTX8z2lSgBBOAxLsvaklV8k4cBFK9snQXE9/DDaFt6Rr7iVZMldczhC0JNgTz+SHXT6CBHuX3e9SdB1Ua44oncaTWz7OBGLbCiK45wIDAQAB
-----END PUBLIC KEY-----`

const eapiKey = 'e82ckenh8dichen8'

const aesEncrypt = (text: string, key: string, aesIv?: string): string => {
	// WEAPI uses CBC and Base64. LinuxAPI and EAPI use ECB and uppercase hex.
	const cipher = forge.cipher.createCipher(aesIv ? 'AES-CBC' : 'AES-ECB', key)
	cipher.start({ iv: aesIv })
	cipher.update(forge.util.createBuffer(text, 'utf8'))

	if (!cipher.finish()) throw new Error('Failed to encrypt NetEase request')

	return aesIv
		? forge.util.encode64(cipher.output.getBytes())
		: cipher.output.toHex().toUpperCase()
}

const rsaEncrypt = (str: string, key: string): string => {
	const forgePublicKey = forge.pki.publicKeyFromPem(key)
	const encrypted = forgePublicKey.encrypt(str, 'NONE')

	return forge.util.bytesToHex(encrypted)
}

export const weapi = (
	object: object,
): { params: string; encSecKey: string } => {
	const text = JSON.stringify(object)
	let secretKey = ''

	for (let i = 0; i < 16; i++) {
		secretKey += base62.charAt(Math.round(Math.random() * 61))
	}

	return {
		params: aesEncrypt(aesEncrypt(text, presetKey, iv), secretKey, iv),
		encSecKey: rsaEncrypt(secretKey.split('').toReversed().join(''), publicKey),
	}
}

export const linuxapi = (object: object): { eparams: string } => {
	const text = JSON.stringify(object)

	return {
		eparams: aesEncrypt(text, linuxapiKey),
	}
}

export const eapi = (
	url: string,
	object: object | string,
): { params: string } => {
	const text = typeof object === 'object' ? JSON.stringify(object) : object
	const message = `nobody${url}use${text}md5forencrypt`
	const md5 = forge.md.md5.create()
	md5.update(message, 'utf8')
	const digest = md5.digest().toHex()
	const data = `${url}-36cd479b6b5-${text}-36cd479b6b5-${digest}`

	return {
		params: aesEncrypt(data, eapiKey),
	}
}

export const eapiResDecrypt = (encryptedParams: string) => {
	if (
		!encryptedParams ||
		encryptedParams.length % 32 !== 0 ||
		/[^a-f0-9]/i.test(encryptedParams)
	) {
		return null
	}

	const decipher = forge.cipher.createDecipher('AES-ECB', eapiKey)
	decipher.start({})
	decipher.update(
		forge.util.createBuffer(forge.util.hexToBytes(encryptedParams)),
	)

	if (!decipher.finish()) return null

	try {
		return JSON.parse(decipher.output.toString())
	} catch {
		return null
	}
}
