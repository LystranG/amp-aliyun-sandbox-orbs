#!/usr/bin/env node
// providers/sprites/dispatch.mjs
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const SPRITES_API_VERSION = '2026-12-01'
const DEFAULT_API_BASE = 'https://api.sprites.dev/v1'
const BOOTSTRAP_SERVICE = 'amp-orb-bootstrap'
const SNAPSHOT_BASE_CHECKPOINT = 'base'
const DISPATCH_DEADLINE_MS = 270_000
const SHORT_TIMEOUT_MS = 45_000
const LONG_TIMEOUT_MS = 240_000
const DEFAULT_SNAPSHOT_TTL_HOURS = 96
const OCI_MANIFEST_ACCEPT = [
	'application/vnd.oci.image.index.v1+json',
	'application/vnd.docker.distribution.manifest.list.v2+json',
	'application/vnd.oci.image.manifest.v1+json',
	'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')

// Prefer Amp's self-updated binary under ~/.amp/bin/amp once present so Amp's
// updater does not loop re-executing an older /usr/local/bin/amp.
const BOOTSTRAP_INNER_SHELL = [
	'uid="$(id -u)"',
	'if [ -z "${USER:-}" ]; then USER="$(id -un)"; export USER; fi',
	'if [ -z "${LOGNAME:-}" ]; then LOGNAME="$USER"; export LOGNAME; fi',
	'if [ -z "${HOME:-}" ]; then',
	'  HOME="$(getent passwd "$uid" 2>/dev/null | cut -d: -f6 || true)"',
	'  if [ -z "$HOME" ]; then [ "$uid" -eq 0 ] && HOME=/root || HOME="/home/$USER"; fi',
	'  export HOME',
	'fi',
	'if [ -z "${SHELL:-}" ]; then',
	'  SHELL="$(getent passwd "$uid" 2>/dev/null | cut -d: -f7 || true)"',
	'  [ -n "$SHELL" ] || SHELL=/bin/bash',
	'  export SHELL',
	'fi',
	'for dir in "$HOME/.nix-profile/bin" "$HOME/.local/bin" "$HOME/.amp/bin"; do',
	'  if [ -d "$dir" ]; then',
	'    case ":$PATH:" in *":$dir:"*) ;; *) PATH="$dir:$PATH" ;; esac',
	'  fi',
	'done',
	'export PATH',
	'cd "$HOME" 2>/dev/null || true',
	'amp_bin="$HOME/.amp/bin/amp"',
	'if [ ! -x "$amp_bin" ] || ! "$amp_bin" --version >/dev/null 2>&1; then',
	'  amp_bin="$(command -v amp)"',
	'fi',
	'exec "$amp_bin" orb bootstrap',
].join('\n')

const BOOTSTRAP_SHELL = [
	'if [ "$(id -u)" -eq 0 ] && id -u user >/dev/null 2>&1; then',
	`  exec sudo -n -H -u user --preserve-env=ORB_TOKEN,AMP_URL -- /bin/sh -lc '${BOOTSTRAP_INNER_SHELL}'`,
	'fi',
	BOOTSTRAP_INNER_SHELL,
].join('\n')

function sha256(value) {
	return createHash('sha256').update(value).digest('hex')
}

function normalizePrefix(rawPrefix = '') {
	const cleaned = rawPrefix
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, '-')
		.replace(/--+/g, '-')
		.replace(/^[^a-z0-9]+/, '')
		.replace(/-+$/, '')
	return cleaned ? `${cleaned}-` : ''
}

export function buildSpriteName(rawId, rawPrefix = '') {
	if (typeof rawId !== 'string' || !rawId.trim()) {
		throw new Error('Identifier is required to build a Sprite name')
	}
	const prefix = normalizePrefix(rawPrefix)
	const trimmed = rawId.trim()
	const sanitized = trimmed
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, '-')
		.replace(/--+/g, '-')
		.replace(/^[^a-z0-9]+/, '')
		.replace(/-+$/, '')

	const direct = `${prefix}${sanitized}`
	if (
		sanitized &&
		sanitized === trimmed.toLowerCase() &&
		direct.length <= 64 &&
		/^[a-z0-9]/.test(direct) &&
		!direct.includes('--')
	) {
		return direct
	}

	const digest = sha256(trimmed).slice(0, 12)
	const maxBaseLen = Math.max(0, 64 - prefix.length - digest.length - 1)
	const base = sanitized.slice(0, maxBaseLen).replace(/-+$/, '')
	const candidate = `${prefix}${base ? `${base}-` : ''}${digest}`.replace(/--+/g, '-')
	return candidate.slice(0, 64)
}

function buildSnapshotCheckpointId(snapshotId) {
	return `amp-${sha256(snapshotId).slice(0, 24)}`
}

function parseWwwAuthenticateParams(header) {
	const params = {}
	for (const match of header.matchAll(/(\w+)="([^"]*)"/g)) {
		params[match[1].toLowerCase()] = match[2]
	}
	return params
}

export async function resolveImageUrl(env, { fetchImpl = fetch, signal } = {}) {
	const imageUrl = env.SPRITES_IMAGE?.trim() || env.ORB_IMAGE?.trim() || ''
	if (!imageUrl) return undefined
	if (imageUrl.includes('@') || !imageUrl.endsWith(':latest')) return imageUrl

	const nameWithoutTag = imageUrl.slice(0, -':latest'.length)
	const slashIndex = nameWithoutTag.indexOf('/')
	const firstSegment = slashIndex === -1 ? '' : nameWithoutTag.slice(0, slashIndex)
	const hasRegistry =
		firstSegment.includes('.') || firstSegment.includes(':') || firstSegment === 'localhost'
	const registry = !hasRegistry || firstSegment === 'docker.io' ? 'registry-1.docker.io' : firstSegment
	let repository = hasRegistry ? nameWithoutTag.slice(slashIndex + 1) : nameWithoutTag
	const validPath = repository.split('/').every((part) => /^[a-z0-9]+(?:[._-]+[a-z0-9]+)*$/.test(part))
	if (!/^[\w.-]+(:\d+)?$/.test(registry) || !validPath) {
		throw new Error('Invalid OCI image reference')
	}
	if (registry === 'registry-1.docker.io' && !repository.includes('/')) {
		repository = `library/${repository}`
	}

	const manifestUrl = new URL(`https://${registry}/v2/${repository}/manifests/latest`)
	const imageAuth = env.SPRITES_IMAGE?.trim() && env.SPRITES_IMAGE_AUTH?.trim()
	const timeout = AbortSignal.timeout(SHORT_TIMEOUT_MS)
	const options = { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
	const headManifest = (authHeader) =>
		fetchImpl(manifestUrl.href, {
			...options,
			method: 'HEAD',
			headers: {
				Accept: OCI_MANIFEST_ACCEPT,
				...(authHeader ? { Authorization: authHeader } : {}),
			},
		})

	let response = await headManifest()
	if (response.status === 401) {
		const wwwAuth = response.headers.get('www-authenticate') || ''
		if (/^Bearer\s+/i.test(wwwAuth)) {
			const { realm, service, scope } = parseWwwAuthenticateParams(wwwAuth)
			if (!realm) {
				throw new Error(`Failed to resolve ${imageUrl}: registry returned invalid Bearer challenge`)
			}
			const tokenUrl = new URL(realm)
			const dockerAuth = registry === 'registry-1.docker.io' && tokenUrl.origin === 'https://auth.docker.io'
			if (tokenUrl.origin !== manifestUrl.origin && !dockerAuth) {
				throw new Error(`Failed to resolve ${imageUrl}: untrusted registry auth realm`)
			}
			if (service) tokenUrl.searchParams.set('service', service)
			if (scope) tokenUrl.searchParams.set('scope', scope)

			const tokenRes = await fetchImpl(tokenUrl.toString(), {
				...options,
				headers: imageAuth ? { Authorization: `Basic ${imageAuth}` } : {},
			})
			if (!tokenRes.ok) {
				await tokenRes.body?.cancel?.()
				throw new Error(`Failed to authenticate with registry for ${imageUrl} (HTTP ${tokenRes.status})`)
			}
			const tokenJson = await tokenRes.json()
			const bearer = tokenJson?.token || tokenJson?.access_token
			if (!bearer) {
				throw new Error(`Registry token response for ${imageUrl} did not include a token`)
			}
			response = await headManifest(`Bearer ${bearer}`)
		} else if (/^Basic\s+/i.test(wwwAuth) && imageAuth) {
			response = await headManifest(`Basic ${imageAuth}`)
		}
	}

	if (!response.ok) {
		throw new Error(`Failed to resolve ${imageUrl} to digest (HTTP ${response.status})`)
	}
	const digest = response.headers.get('docker-content-digest')?.trim() || ''
	if (!/^sha256:[a-f0-9]{64}$/i.test(digest)) {
		throw new Error(`Registry did not return a valid sha256 digest for ${imageUrl}`)
	}
	return `${nameWithoutTag}@${digest}`
}

function parseOptionalNumber(raw, name, { min, max, integer = false }) {
	if (raw === undefined || raw === null || String(raw).trim() === '') return undefined
	const value = Number(raw)
	if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
		throw new Error(`${name} must be a ${integer ? 'whole ' : ''}number between ${min} and ${max}`)
	}
	return value
}

async function buildSpriteConfig(env, { fetchImpl = fetch, signal } = {}) {
	const config = { auto_idle: false }
	const imageUrl = await resolveImageUrl(env, { fetchImpl, signal })
	if (imageUrl) config.image_url = imageUrl
	if (env.SPRITES_IMAGE_AUTH?.trim()) config.image_auth = env.SPRITES_IMAGE_AUTH.trim()

	const init = env.SPRITES_INIT?.trim()
	if (init) {
		if (!['auto', 'systemd', 'none'].includes(init)) {
			throw new Error('SPRITES_INIT must be one of auto, systemd, or none')
		}
		config.init = init
	}

	const maxCpus = parseOptionalNumber(env.SPRITES_MAX_CPUS, 'SPRITES_MAX_CPUS', {
		min: 1,
		max: 16,
		integer: true,
	})
	const maxRamGb = parseOptionalNumber(env.SPRITES_MAX_RAM_GB, 'SPRITES_MAX_RAM_GB', {
		min: 0.25,
		max: 32,
	})
	const maxDiskGb = parseOptionalNumber(env.SPRITES_MAX_DISK_GB, 'SPRITES_MAX_DISK_GB', {
		min: 1,
		max: 1024,
	})
	if (maxCpus !== undefined) config.max_cpus = maxCpus
	if (maxRamGb !== undefined) config.max_ram_gb = maxRamGb
	if (maxDiskGb !== undefined) config.max_disk_gb = maxDiskGb
	return config
}

export class SpritesApiError extends Error {
	constructor(message, { status, code } = {}) {
		super(message)
		this.name = 'SpritesApiError'
		this.status = status
		this.code = code
	}
}

export function createSpritesClient({ token, apiBase = DEFAULT_API_BASE, fetchImpl = fetch, signal } = {}) {
	if (typeof token !== 'string' || !token.trim()) {
		throw new Error('SPRITES_TOKEN is required')
	}
	const base = apiBase.replace(/\/+$/, '')

	return {
		async request(
			method,
			path,
			{ body, timeoutMs = SHORT_TIMEOUT_MS, allowNotFound = false, allowConflict = false } = {},
		) {
			const signals = [AbortSignal.timeout(timeoutMs)]
			if (signal) signals.push(signal)

			const headers = {
				Authorization: `Bearer ${token.trim()}`,
				'Sprites-Api-Version': SPRITES_API_VERSION,
			}
			if (body !== undefined) {
				headers['Content-Type'] = 'application/json'
			}

			const response = await fetchImpl(`${base}${path}`, {
				method,
				redirect: 'error',
				headers,
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.any(signals),
			})

			if (allowNotFound && response.status === 404) {
				await response.body?.cancel?.()
				return null
			}
			if (allowConflict && response.status === 409) {
				await response.body?.cancel?.()
				return { conflict: true }
			}

			const raw = await response.text()
			if (!response.ok) {
				let parsed
				try {
					parsed = raw ? JSON.parse(raw) : null
				} catch {
					parsed = null
				}
				const code = parsed?.code || parsed?.error?.code
				const detail = parsed?.message || parsed?.error?.message || parsed?.error || `HTTP ${response.status}`
				throw new SpritesApiError(`Sprites API ${method} ${path} failed (${response.status}): ${detail}`, {
					status: response.status,
					code,
				})
			}

			if (response.status === 204 || !raw.trim()) {
				return {}
			}

			const contentType = response.headers?.get?.('content-type') || ''
			if (contentType.includes('ndjson')) {
				const events = raw
					.trim()
					.split('\n')
					.filter((line) => line.trim())
					.map((line) => JSON.parse(line))
				const errorEvent = events.find((e) => e.type === 'error')
				if (errorEvent) {
					const errCode = errorEvent.code || errorEvent.error?.code
					const errMsg = errorEvent.error?.message || errorEvent.error || 'stream error'
					throw new SpritesApiError(`Sprites stream ${method} ${path} failed: ${errMsg}`, {
						status: response.status,
						code: errCode,
					})
				}
				return events
			}

			return JSON.parse(raw)
		},
	}
}

async function stopBootstrapService(api, spriteName) {
	const existing = await api.request('GET', `/sprites/${spriteName}/services/${BOOTSTRAP_SERVICE}`, {
		allowNotFound: true,
	})
	const service = existing?.data
	if (!service?.process) return

	const hasEnv = Object.keys(service.process.env || {}).length > 0
	const alreadyStopped =
		service.desired_state === 'stopped' &&
		(service.runtime?.status === 'stopped' || service.runtime?.running === false)
	if (alreadyStopped && !hasEnv) return

	// Strip ORB_TOKEN from the persisted service definition before pausing or snapshotting.
	const { runtime: _runtime, ...definition } = service
	await api.request('PUT', `/sprites/${spriteName}/services/${BOOTSTRAP_SERVICE}`, {
		body: {
			...definition,
			process: { ...definition.process, env: {} },
			desired_state: 'stopped',
		},
	})
}

async function pruneExpiredSnapshots(api, snapPrefix, keepName, ttlHours, nowMs) {
	if (!(ttlHours > 0)) return
	const cutoffMs = nowMs - ttlHours * 60 * 60 * 1000
	let continuationToken = null

	try {
		do {
			const query = new URLSearchParams({ prefix: snapPrefix, max_results: '100' })
			if (continuationToken) query.set('continuation_token', continuationToken)
			const listing = await api.request('GET', `/sprites?${query.toString()}`)
			for (const item of listing?.sprites || []) {
				if (item.name === keepName) continue
				const createdMs = item.created_at_ms ?? (item.created_at ? Date.parse(item.created_at) : NaN)
				if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
					await api.request('DELETE', `/sprites/${item.name}`, { allowNotFound: true })
				}
			}
			continuationToken = listing?.has_more ? listing.next_continuation_token : null
		} while (continuationToken)
	} catch (err) {
		console.error('Failed to prune expired Sprites snapshots:', err.message)
	}
}

async function saveProjectSnapshot(api, sourceSpriteName, snapshotId, env, nowMs) {
	const snapPrefix = `${normalizePrefix(env.SPRITES_NAME_PREFIX)}snap-`
	const snapName = buildSpriteName(snapshotId, snapPrefix)
	const sourceCheckpointId = buildSnapshotCheckpointId(snapshotId)

	const existingSnap = await api.request('GET', `/sprites/${snapName}`, { allowNotFound: true })
	if (!existingSnap) {
		await api.request('POST', `/sprites/${sourceSpriteName}/checkpoint`, {
			body: { id: sourceCheckpointId, comment: `amp-snapshot:${snapshotId}` },
			timeoutMs: LONG_TIMEOUT_MS,
			allowConflict: true,
		})
		await api.request('POST', `/sprites/${sourceSpriteName}/fork`, {
			body: { id: sourceCheckpointId, new_sprite_name: snapName },
			timeoutMs: LONG_TIMEOUT_MS,
		})
		let checkpointErr
		try {
			await api.request('POST', `/sprites/${snapName}/checkpoint`, {
				body: { id: SNAPSHOT_BASE_CHECKPOINT, comment: `amp-snapshot:${snapshotId}` },
				timeoutMs: LONG_TIMEOUT_MS,
				allowConflict: true,
			})
		} catch (err) {
			checkpointErr = err
		}
		try {
			// Snapshot Sprites inherit auto_idle=false from source; cold-stop immediately so they never idle-burn compute.
			await api.request('POST', `/sprites/${snapName}/stop`, {
				body: { cold: true },
				timeoutMs: LONG_TIMEOUT_MS,
				allowNotFound: Boolean(checkpointErr),
			})
		} catch (stopErr) {
			if (!checkpointErr) throw stopErr
			console.error(`Failed to cold-stop snapshot Sprite ${snapName}:`, stopErr.message)
		}
		if (checkpointErr) throw checkpointErr
	} else if (existingSnap.status === 'running') {
		await api.request('POST', `/sprites/${snapName}/stop`, {
			body: { cold: true },
			timeoutMs: LONG_TIMEOUT_MS,
		})
	}

	const ttlHours = parseOptionalNumber(env.SPRITES_SNAPSHOT_TTL_HOURS, 'SPRITES_SNAPSHOT_TTL_HOURS', {
		min: 0,
		max: 24 * 365,
	})
	await pruneExpiredSnapshots(api, snapPrefix, snapName, ttlHours ?? DEFAULT_SNAPSHOT_TTL_HOURS, nowMs)
}

export async function dispatch(
	env = process.env,
	{ api, fetchImpl = fetch, signal, now = Date.now } = {},
) {
	const { ORB_OPERATION, ORB_ID, ORB_TOKEN, AMP_URL, ORB_SNAPSHOT_ID } = env
	if (!['spawn', 'pause', 'delete'].includes(ORB_OPERATION)) {
		throw new Error(`Unsupported ORB_OPERATION: ${ORB_OPERATION || '(empty)'}`)
	}
	if (typeof ORB_ID !== 'string' || !ORB_ID.trim()) {
		throw new Error('ORB_ID is required')
	}

	const client =
		api ||
		createSpritesClient({
			token: env.SPRITES_TOKEN,
			apiBase: env.SPRITES_API_BASE?.trim() || DEFAULT_API_BASE,
			fetchImpl,
			signal,
		})

	const prefix = normalizePrefix(env.SPRITES_NAME_PREFIX)
	const spriteName = buildSpriteName(ORB_ID, prefix)

	if (ORB_OPERATION === 'delete') {
		await client.request('DELETE', `/sprites/${spriteName}`, { allowNotFound: true })
		return
	}

	if (ORB_OPERATION === 'pause') {
		const sprite = await client.request('GET', `/sprites/${spriteName}`, { allowNotFound: true })
		if (!sprite) return

		await stopBootstrapService(client, spriteName)

		if (ORB_SNAPSHOT_ID?.trim()) {
			await saveProjectSnapshot(client, spriteName, ORB_SNAPSHOT_ID.trim(), env, now())
		}

		const pauseMode = env.SPRITES_PAUSE_MODE?.trim() || 'warm'
		if (!['warm', 'cold', 'suspend'].includes(pauseMode)) {
			throw new Error('SPRITES_PAUSE_MODE must be one of warm, cold, or suspend')
		}
		const stopBody =
			pauseMode === 'cold' ? { cold: true } : pauseMode === 'suspend' ? { mode: 'suspend' } : {}
		await client.request('POST', `/sprites/${spriteName}/stop`, {
			body: stopBody,
			timeoutMs: LONG_TIMEOUT_MS,
		})
		return
	}

	// ORB_OPERATION === 'spawn'
	if (typeof ORB_TOKEN !== 'string' || !ORB_TOKEN.trim()) {
		throw new Error('ORB_TOKEN is required for spawn')
	}

	let sprite = await client.request('GET', `/sprites/${spriteName}`, { allowNotFound: true })
	if (!sprite) {
		if (ORB_SNAPSHOT_ID?.trim()) {
			const snapName = buildSpriteName(ORB_SNAPSHOT_ID.trim(), `${prefix}snap-`)
			try {
				await client.request('POST', `/sprites/${snapName}/fork`, {
					body: { id: SNAPSHOT_BASE_CHECKPOINT, new_sprite_name: spriteName },
					timeoutMs: LONG_TIMEOUT_MS,
				})
				sprite = { name: spriteName, status: 'cold' }
			} catch (err) {
				console.error(
					`Failed to fork from snapshot ${snapName} (${err.message}); falling back to fresh image`,
				)
			}
		}

		if (!sprite) {
			const config = await buildSpriteConfig(env, { fetchImpl, signal })
			const labels = ['amp-role=orb']
			if (prefix) labels.push(`amp-prefix=${prefix.slice(0, -1)}`)
			const created = await client.request('POST', '/sprites', {
				body: { name: spriteName, labels, config },
				timeoutMs: LONG_TIMEOUT_MS,
			})
			sprite = created?.data ?? created
		}
	}

	if (sprite.status !== 'running') {
		await client.request('POST', `/sprites/${spriteName}/start`, { timeoutMs: LONG_TIMEOUT_MS })
	}

	await stopBootstrapService(client, spriteName)

	const bootstrapEnv = { ORB_TOKEN, ...(AMP_URL ? { AMP_URL } : {}) }
	await client.request('PUT', `/sprites/${spriteName}/services/${BOOTSTRAP_SERVICE}`, {
		body: {
			process: {
				shell: BOOTSTRAP_SHELL,
				env: bootstrapEnv,
			},
			restart: 'always',
			desired_state: 'running',
		},
	})
}

function isEntrypoint() {
	if (!process.argv[1]) return false
	try {
		return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
	} catch {
		return false
	}
}

if (isEntrypoint()) {
	const abort = new AbortController()
	const timer = setTimeout(() => abort.abort(new Error('Dispatch deadline exceeded')), DISPATCH_DEADLINE_MS)
	process.once('SIGTERM', () => abort.abort())
	process.once('SIGINT', () => abort.abort())
	try {
		await dispatch(process.env, { signal: abort.signal })
	} finally {
		clearTimeout(timer)
	}
}
