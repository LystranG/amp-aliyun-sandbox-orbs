import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildSpriteName, dispatch, resolveImageUrl, SpritesApiError } from './dispatch.mjs'

const BASE_ENV = {
	ORB_ID: 'amp-01a2ae39-7b34-77aa-b43b-0d36c052b869',
	ORB_TOKEN: 'tok_orb_secret',
	ORB_IMAGE: 'us-central1-docker.pkg.dev/amp-prod-0/amp-orb/amp-orb@sha256:abc123',
	SPRITES_TOKEN: 'fm2_test_token',
	SPRITES_NAME_PREFIX: 'personal',
}

function jsonResponse(body, { status = 200, contentType = 'application/json' } = {}) {
	return new Response(body === null ? null : typeof body === 'string' ? body : JSON.stringify(body), {
		status,
		headers: contentType ? { 'content-type': contentType } : {},
	})
}

function createFakeFetch(handler) {
	const requests = []
	const fetchImpl = async (url, init = {}) => {
		const parsedUrl = new URL(url)
		const req = {
			method: init.method || 'GET',
			path: `${parsedUrl.pathname}${parsedUrl.search}`,
			headers: init.headers || {},
			body: init.body ? JSON.parse(init.body) : undefined,
		}
		requests.push(req)
		return handler(req, requests.length)
	}
	return { fetchImpl, requests }
}

test('buildSpriteName keeps valid names readable and hashes overflowing or unsafe identifiers', () => {
	assert.equal(
		buildSpriteName('amp-01a2ae39-7b34-77aa-b43b-0d36c052b869', 'personal'),
		'personal-amp-01a2ae39-7b34-77aa-b43b-0d36c052b869',
	)

	const longName = buildSpriteName(`amp-${'x'.repeat(80)}`, 'workspace')
	assert.ok(longName.length <= 64)
	assert.match(longName, /^[a-z0-9][a-z0-9._-]+$/)
	assert.equal(longName.includes('--'), false)

	const a = buildSpriteName('foo--bar')
	const b = buildSpriteName('foo/bar')
	assert.notEqual(a, b)
	assert.equal(a.includes('--'), false)

	assert.throws(() => buildSpriteName('   '), /Identifier is required/)
})

test('spawn creates a new Sprite with custom image, auto_idle=false, and starts bootstrap service', async () => {
	const name = 'personal-amp-01a2ae39-7b34-77aa-b43b-0d36c052b869'
	const { fetchImpl, requests } = createFakeFetch((req) => {
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}`) return jsonResponse({}, { status: 404 })
		if (req.method === 'POST' && req.path === '/v1/sprites') {
			return jsonResponse({ id: 'spr_1', name, status: 'running' }, { status: 201 })
		}
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}/services/amp-orb-bootstrap`) {
			return jsonResponse({}, { status: 404 })
		}
		if (req.method === 'PUT' && req.path === `/v1/sprites/${name}/services/amp-orb-bootstrap`) {
			return jsonResponse('{"type":"sprite","name":"' + name + '","services":{}}\n', {
				contentType: 'application/x-ndjson',
			})
		}
		throw new Error(`Unexpected request: ${req.method} ${req.path}`)
	})

	await dispatch(
		{
			...BASE_ENV,
			ORB_OPERATION: 'spawn',
			AMP_URL: 'https://ampcode.com',
			SPRITES_IMAGE: 'ghcr.io/lystrang/amp-aliyun-sandbox-orbs:20261226',
			SPRITES_MAX_CPUS: '4',
			SPRITES_MAX_RAM_GB: '8',
			SPRITES_INIT: 'systemd',
		},
		{ fetchImpl },
	)

	assert.equal(requests[0].headers['Sprites-Api-Version'], '2026-12-01')
	assert.equal(requests[0].headers.Authorization, 'Bearer fm2_test_token')

	const createReq = requests.find((r) => r.method === 'POST' && r.path === '/v1/sprites')
	assert.deepEqual(createReq.body, {
		name,
		labels: ['amp-role=orb', 'amp-prefix=personal'],
		config: {
			auto_idle: false,
			image_url: 'ghcr.io/lystrang/amp-aliyun-sandbox-orbs:20261226',
			init: 'systemd',
			max_cpus: 4,
			max_ram_gb: 8,
		},
	})

	const putServiceReq = requests.find((r) => r.method === 'PUT')
	assert.equal(putServiceReq.body.desired_state, 'running')
	assert.deepEqual(putServiceReq.body.process.env, {
		ORB_TOKEN: 'tok_orb_secret',
		AMP_URL: 'https://ampcode.com',
	})
	assert.match(putServiceReq.body.process.shell, /exec "\$amp_bin" orb bootstrap/)
	execFileSync('/bin/sh', ['-n', '-c', putServiceReq.body.process.shell])
})

test('fresh spawn resolves :latest through GHCR and sends only the pinned image to Sprites', async () => {
	const digest = `sha256:${'ab'.repeat(32)}`
	const { fetchImpl, requests } = createFakeFetch((req) => {
		if (req.method === 'HEAD' && req.path === '/v2/org/orb/manifests/latest') {
			assert.match(req.headers.Accept, /application\/vnd.oci.image.index/)
			if (!req.headers.Authorization) {
				return new Response(null, { status: 401, headers: {
					'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:org/orb:pull"',
				} })
			}
			assert.equal(req.headers.Authorization, 'Bearer registry-token')
			return new Response(null, { headers: { 'docker-content-digest': digest } })
		}
		if (req.path === '/token?service=ghcr.io&scope=repository%3Aorg%2Forb%3Apull') {
			assert.equal(req.headers.Authorization, undefined)
			return jsonResponse({ token: 'registry-token' })
		}
		if (req.method === 'GET' && req.path.startsWith('/v1/sprites/')) return jsonResponse({}, { status: 404 })
		if (req.method === 'POST' && req.path === '/v1/sprites') return jsonResponse({ status: 'running' })
		if (req.method === 'PUT') return jsonResponse({})
		throw new Error(`Unexpected request: ${req.method} ${req.path}`)
	})

	await dispatch({ ...BASE_ENV, ORB_OPERATION: 'spawn', SPRITES_IMAGE: 'ghcr.io/org/orb:latest' }, { fetchImpl })
	const create = requests.find((req) => req.path === '/v1/sprites')
	assert.equal(create.body.config.image_url, `ghcr.io/org/orb@${digest}`)
})

test('latest requires a valid manifest digest', async () => {
	await assert.rejects(
		resolveImageUrl({ ORB_IMAGE: 'docker.io/alpine:latest' }, {
			fetchImpl: async (url) => {
				assert.equal(url, 'https://registry-1.docker.io/v2/library/alpine/manifests/latest')
				return new Response(null, { headers: { 'docker-content-digest': 'sha256:abc' } })
			},
		}),
		/valid sha256 digest/,
	)
})

test('private registry credentials never follow a challenge to an unrelated host', async () => {
	const { fetchImpl, requests } = createFakeFetch(() => new Response(null, {
		status: 401, headers: { 'www-authenticate': 'Bearer realm="https://other.example/token"' },
	}))
	await assert.rejects(
		resolveImageUrl({ SPRITES_IMAGE: 'ghcr.io/org/orb:latest', SPRITES_IMAGE_AUTH: 'private' }, { fetchImpl }),
		/untrusted registry auth realm/,
	)
	assert.equal(requests.length, 1)
	assert.equal(requests[0].headers.Authorization, undefined)
})

test('spawn wakes an existing stopped Sprite and replaces running bootstrap token', async () => {
	const name = 'personal-amp-01a2ae39-7b34-77aa-b43b-0d36c052b869'
	const { fetchImpl, requests } = createFakeFetch((req) => {
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}`) {
			return jsonResponse({ id: 'spr_1', name, status: 'warm_stopped' })
		}
		if (req.method === 'POST' && req.path === `/v1/sprites/${name}/start`) {
			return jsonResponse('{"type":"sprite_resumed"}\n', { contentType: 'application/x-ndjson' })
		}
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}/services/amp-orb-bootstrap`) {
			return jsonResponse({
				data: {
					desired_state: 'running',
					process: { shell: 'exec amp orb bootstrap', env: { ORB_TOKEN: 'old' } },
					runtime: { status: 'running', running: true },
				},
			})
		}
		if (req.method === 'PUT' && req.path === `/v1/sprites/${name}/services/amp-orb-bootstrap`) {
			return jsonResponse('{"type":"sprite","name":"' + name + '"}\n', {
				contentType: 'application/x-ndjson',
			})
		}
		throw new Error(`Unexpected request: ${req.method} ${req.path}`)
	})

	await dispatch({ ...BASE_ENV, ORB_OPERATION: 'spawn', SPRITES_IMAGE: 'ghcr.io/org/orb:latest' }, { fetchImpl })

	assert.deepEqual(
		requests.map((r) => `${r.method} ${r.path}`),
		[
			`GET /v1/sprites/${name}`,
			`POST /v1/sprites/${name}/start`,
			`GET /v1/sprites/${name}/services/amp-orb-bootstrap`,
			`PUT /v1/sprites/${name}/services/amp-orb-bootstrap`,
			`PUT /v1/sprites/${name}/services/amp-orb-bootstrap`,
		],
	)
	assert.equal(requests[3].body.desired_state, 'stopped')
	assert.deepEqual(requests[3].body.process.env, {})
	assert.equal(requests[4].body.desired_state, 'running')
	assert.equal(requests[4].body.process.env.ORB_TOKEN, 'tok_orb_secret')
})

test('spawn forks from snapshot Sprite when ORB_SNAPSHOT_ID exists, and falls back to image on miss', async () => {
	const name = 'personal-amp-01a2ae39-7b34-77aa-b43b-0d36c052b869'
	const snapName = 'personal-snap-proj-v1'

	// Happy path: fork succeeds
	const hit = createFakeFetch((req) => {
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}`) return jsonResponse({}, { status: 404 })
		if (req.method === 'POST' && req.path === `/v1/sprites/${snapName}/fork`) {
			return jsonResponse('{"type":"fork","sprite_name":"' + name + '"}\n', {
				contentType: 'application/x-ndjson',
			})
		}
		if (req.method === 'POST' && req.path === `/v1/sprites/${name}/start`) {
			return jsonResponse('{"type":"vm"}\n', { contentType: 'application/x-ndjson' })
		}
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}/services/amp-orb-bootstrap`) {
			return jsonResponse({}, { status: 404 })
		}
		if (req.method === 'PUT' && req.path === `/v1/sprites/${name}/services/amp-orb-bootstrap`) {
			return jsonResponse('{"type":"sprite","name":"' + name + '"}\n', {
				contentType: 'application/x-ndjson',
			})
		}
		throw new Error(`Unexpected request: ${req.method} ${req.path}`)
	})

	await dispatch(
		{ ...BASE_ENV, ORB_OPERATION: 'spawn', ORB_SNAPSHOT_ID: 'proj-v1', SPRITES_IMAGE: 'ghcr.io/org/orb:latest' },
		{ fetchImpl: hit.fetchImpl },
	)
	assert.equal(
		hit.requests.some((r) => r.method === 'POST' && r.path === '/v1/sprites'),
		false,
	)
	const forkReq = hit.requests.find((r) => r.path === `/v1/sprites/${snapName}/fork`)
	assert.deepEqual(forkReq.body, { id: 'base', new_sprite_name: name })

	// Fallback path: fork returns 404 -> creates from ORB_IMAGE
	const miss = createFakeFetch((req) => {
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}`) return jsonResponse({}, { status: 404 })
		if (req.method === 'POST' && req.path === `/v1/sprites/${snapName}/fork`) {
			return jsonResponse({ code: 'not_found', message: 'snapshot not found' }, { status: 404 })
		}
		if (req.method === 'POST' && req.path === '/v1/sprites') {
			return jsonResponse({ id: 'spr_2', name, status: 'running' }, { status: 201 })
		}
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}/services/amp-orb-bootstrap`) {
			return jsonResponse({}, { status: 404 })
		}
		if (req.method === 'PUT' && req.path === `/v1/sprites/${name}/services/amp-orb-bootstrap`) {
			return jsonResponse('{"type":"sprite","name":"' + name + '"}\n', {
				contentType: 'application/x-ndjson',
			})
		}
		throw new Error(`Unexpected request: ${req.method} ${req.path}`)
	})

	await dispatch({ ...BASE_ENV, ORB_OPERATION: 'spawn', ORB_SNAPSHOT_ID: 'proj-v1' }, { fetchImpl: miss.fetchImpl })
	const fallbackCreate = miss.requests.find((r) => r.method === 'POST' && r.path === '/v1/sprites')
	assert.equal(fallbackCreate.body.config.image_url, BASE_ENV.ORB_IMAGE)
})

test('pause strips token, saves project snapshot Sprite, prunes expired snapshots, and stops Sprite', async () => {
	const name = 'personal-amp-01a2ae39-7b34-77aa-b43b-0d36c052b869'
	const snapName = 'personal-snap-proj-v2'
	const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0)
	const oldMs = nowMs - 100 * 60 * 60 * 1000
	const freshMs = nowMs - 10 * 60 * 60 * 1000

	const { fetchImpl, requests } = createFakeFetch((req) => {
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}`) {
			return jsonResponse({ id: 'spr_1', name, status: 'running' })
		}
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}/services/amp-orb-bootstrap`) {
			return jsonResponse({
				data: {
					desired_state: 'running',
					process: { shell: 'exec amp orb bootstrap', env: { ORB_TOKEN: 'secret' } },
					runtime: { status: 'running', running: true },
				},
			})
		}
		if (req.method === 'PUT' && req.path === `/v1/sprites/${name}/services/amp-orb-bootstrap`) {
			return jsonResponse('{"type":"sprite","name":"' + name + '"}\n', {
				contentType: 'application/x-ndjson',
			})
		}
		if (req.method === 'GET' && req.path === `/v1/sprites/${snapName}`) {
			return jsonResponse({}, { status: 404 })
		}
		if (req.method === 'POST' && req.path === `/v1/sprites/${name}/checkpoint`) {
			return jsonResponse('{"type":"info","data":"  ID: amp-123"}\n', {
				contentType: 'application/x-ndjson',
			})
		}
		if (req.method === 'POST' && req.path === `/v1/sprites/${name}/fork`) {
			return jsonResponse('{"type":"fork","sprite_name":"' + snapName + '"}\n', {
				contentType: 'application/x-ndjson',
			})
		}
		if (req.method === 'POST' && req.path === `/v1/sprites/${snapName}/checkpoint`) {
			return jsonResponse('{"type":"info","data":"  ID: base"}\n', {
				contentType: 'application/x-ndjson',
			})
		}
		if (req.method === 'POST' && req.path === `/v1/sprites/${snapName}/stop`) {
			return jsonResponse('{"type":"sprite_stopped","status":"cold"}\n', {
				contentType: 'application/x-ndjson',
			})
		}
		if (req.method === 'GET' && req.path === '/v1/sprites?prefix=personal-snap-&max_results=100') {
			return jsonResponse({
				sprites: [
					{ name: snapName, created_at_ms: nowMs },
					{ name: 'personal-snap-expired', created_at_ms: oldMs },
					{ name: 'personal-snap-active', created_at_ms: freshMs },
				],
				has_more: false,
				next_continuation_token: null,
			})
		}
		if (req.method === 'DELETE' && req.path === '/v1/sprites/personal-snap-expired') {
			return jsonResponse(null, { status: 204, contentType: '' })
		}
		if (req.method === 'POST' && req.path === `/v1/sprites/${name}/stop`) {
			return jsonResponse('{"type":"sprite_stopped","status":"warm_stopped"}\n', {
				contentType: 'application/x-ndjson',
			})
		}
		throw new Error(`Unexpected request: ${req.method} ${req.path}`)
	})

	await dispatch(
		{ ...BASE_ENV, ORB_OPERATION: 'pause', ORB_SNAPSHOT_ID: 'proj-v2' },
		{ fetchImpl, now: () => nowMs },
	)

	// Token stripped before checkpointing
	const putIdx = requests.findIndex((r) => r.method === 'PUT')
	const ckptIdx = requests.findIndex((r) => r.path === `/v1/sprites/${name}/checkpoint`)
	assert.ok(putIdx >= 0 && ckptIdx > putIdx)
	assert.deepEqual(requests[putIdx].body.process.env, {})
	assert.equal(requests[putIdx].body.desired_state, 'stopped')

	// Only expired snapshot deleted, active & current kept
	assert.deepEqual(
		requests.filter((r) => r.method === 'DELETE').map((r) => r.path),
		['/v1/sprites/personal-snap-expired'],
	)

	// Snapshot Sprite cold-stopped immediately after base checkpoint
	const snapCkptIdx = requests.findIndex((r) => r.path === `/v1/sprites/${snapName}/checkpoint`)
	const snapStopIdx = requests.findIndex((r) => r.path === `/v1/sprites/${snapName}/stop`)
	assert.ok(snapCkptIdx >= 0 && snapStopIdx === snapCkptIdx + 1)
	assert.deepEqual(requests[snapStopIdx].body, { cold: true })

	// Warm stop called last on source Sprite
	assert.equal(requests.at(-1).path, `/v1/sprites/${name}/stop`)
	assert.deepEqual(requests.at(-1).body, {})
})

test('delete is idempotent on 404 and surfaces NDJSON stream errors cleanly', async () => {
	const name = 'personal-amp-01a2ae39-7b34-77aa-b43b-0d36c052b869'
	const del = createFakeFetch((req) => {
		assert.equal(req.method, 'DELETE')
		assert.equal(req.path, `/v1/sprites/${name}`)
		return jsonResponse({}, { status: 404 })
	})
	await dispatch({ ...BASE_ENV, ORB_OPERATION: 'delete' }, { fetchImpl: del.fetchImpl })

	const errStream = createFakeFetch((req) => {
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}`) {
			return jsonResponse({ id: 'spr_1', name, status: 'running' })
		}
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}/services/amp-orb-bootstrap`) {
			return jsonResponse({}, { status: 404 })
		}
		if (req.method === 'POST' && req.path === `/v1/sprites/${name}/stop`) {
			return jsonResponse(
				'{"type":"sprite_status","status":"stopping"}\n{"type":"error","error":{"code":"stop_failed","message":"busy"}}\n',
				{ contentType: 'application/x-ndjson' },
			)
		}
		throw new Error(`Unexpected request: ${req.method} ${req.path}`)
	})

	await assert.rejects(
		() => dispatch({ ...BASE_ENV, ORB_OPERATION: 'pause' }, { fetchImpl: errStream.fetchImpl }),
		(err) => err instanceof SpritesApiError && err.code === 'stop_failed',
	)
})

test('bootstrap shell populates HOME, USER, LOGNAME, SHELL, and PATH when Sprites omits them', async () => {
	const name = 'personal-amp-01a2ae39-7b34-77aa-b43b-0d36c052b869'
	const { fetchImpl, requests } = createFakeFetch((req) => {
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}`) return jsonResponse({}, { status: 404 })
		if (req.method === 'POST' && req.path === '/v1/sprites') return jsonResponse({ status: 'running' }, { status: 201 })
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}/services/amp-orb-bootstrap`) {
			return jsonResponse({}, { status: 404 })
		}
		if (req.method === 'PUT' && req.path === `/v1/sprites/${name}/services/amp-orb-bootstrap`) {
			return jsonResponse({})
		}
		throw new Error(`Unexpected request: ${req.method} ${req.path}`)
	})

	await dispatch({ ...BASE_ENV, ORB_OPERATION: 'spawn' }, { fetchImpl })
	const shell = requests.find((r) => r.method === 'PUT').body.process.shell

	const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'sprites-bootstrap-test-')))
	try {
		const fakeBin = join(tempRoot, 'bin')
		const fakeHome = join(tempRoot, 'home')
		const ampDir = join(fakeHome, '.amp', 'bin')
		mkdirSync(fakeBin, { recursive: true })
		mkdirSync(ampDir, { recursive: true })

		const fakeGetent = join(fakeBin, 'getent')
		writeFileSync(fakeGetent, `#!/bin/sh\nprintf 'user:x:1000:1000::%s:/bin/bash\n' '${fakeHome}'\n`)
		chmodSync(fakeGetent, 0o755)

		const fakeAmp = join(ampDir, 'amp')
		writeFileSync(
			fakeAmp,
			'#!/bin/sh\nif [ "$1" = "--version" ]; then echo "0.0.0-test"; exit 0; fi\nprintf "HOME=%s\nPWD=%s\nUSER=%s\nLOGNAME=%s\nSHELL=%s\nPATH=%s\nORB_TOKEN=%s\nARGS=%s\n" "$HOME" "$PWD" "$USER" "$LOGNAME" "$SHELL" "$PATH" "$ORB_TOKEN" "$*"\n',
		)
		chmodSync(fakeAmp, 0o755)

		const marker = "'\nfi\n"
		const markerIdx = shell.indexOf(marker)
		const inner = markerIdx >= 0 ? shell.slice(markerIdx + marker.length) : ''
		assert.ok(inner, 'expected fallback inner bootstrap shell')

		const out = execFileSync('/bin/sh', ['-c', inner], {
			env: {
				PATH: `${fakeBin}:/usr/bin:/bin`,
				ORB_TOKEN: 'tok_orb_secret',
			},
			encoding: 'utf8',
		})
		const vars = Object.fromEntries(out.trim().split('\n').map((l) => {
			const i = l.indexOf('=')
			return [l.slice(0, i), l.slice(i + 1)]
		}))
		assert.equal(vars.HOME, fakeHome)
		assert.equal(vars.PWD, fakeHome)
		assert.ok(vars.USER.length > 0)
		assert.equal(vars.LOGNAME, vars.USER)
		assert.equal(vars.SHELL, '/bin/bash')
		assert.ok(vars.PATH.startsWith(`${ampDir}:`), `expected ${ampDir} first in PATH, got: ${vars.PATH}`)
		assert.equal(vars.ORB_TOKEN, 'tok_orb_secret')
		assert.equal(vars.ARGS, 'orb bootstrap')
	} finally {
		rmSync(tempRoot, { recursive: true, force: true })
	}
})

test('saveProjectSnapshot cold-stops an already-running existing snapshot and stops on checkpoint error', async () => {
	const name = 'personal-amp-01a2ae39-7b34-77aa-b43b-0d36c052b869'
	const snapName = 'personal-snap-proj-v3'

	// Case 1: existing snapshot is still running -> cold-stop it
	const existing = createFakeFetch((req) => {
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}`) return jsonResponse({ name, status: 'running' })
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}/services/amp-orb-bootstrap`) {
			return jsonResponse({}, { status: 404 })
		}
		if (req.method === 'GET' && req.path === `/v1/sprites/${snapName}`) {
			return jsonResponse({ name: snapName, status: 'running' })
		}
		if (req.method === 'POST' && req.path === `/v1/sprites/${snapName}/stop`) {
			return jsonResponse('{"type":"sprite_stopped","status":"cold"}\n', { contentType: 'application/x-ndjson' })
		}
		if (req.method === 'GET' && req.path.startsWith('/v1/sprites?prefix=personal-snap-')) {
			return jsonResponse({ sprites: [], has_more: false })
		}
		if (req.method === 'POST' && req.path === `/v1/sprites/${name}/stop`) {
			return jsonResponse('{"type":"sprite_stopped","status":"warm_stopped"}\n', { contentType: 'application/x-ndjson' })
		}
		throw new Error(`Unexpected request: ${req.method} ${req.path}`)
	})

	await dispatch({ ...BASE_ENV, ORB_OPERATION: 'pause', ORB_SNAPSHOT_ID: 'proj-v3' }, { fetchImpl: existing.fetchImpl })
	const snapStop = existing.requests.find((r) => r.path === `/v1/sprites/${snapName}/stop`)
	assert.deepEqual(snapStop?.body, { cold: true })

	// Case 2: base checkpoint fails -> still cold-stops forked snapshot and preserves original error
	const failed = createFakeFetch((req) => {
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}`) return jsonResponse({ name, status: 'running' })
		if (req.method === 'GET' && req.path === `/v1/sprites/${name}/services/amp-orb-bootstrap`) {
			return jsonResponse({}, { status: 404 })
		}
		if (req.method === 'GET' && req.path === `/v1/sprites/${snapName}`) return jsonResponse({}, { status: 404 })
		if (req.method === 'POST' && req.path === `/v1/sprites/${name}/checkpoint`) return jsonResponse({})
		if (req.method === 'POST' && req.path === `/v1/sprites/${name}/fork`) return jsonResponse({})
		if (req.method === 'POST' && req.path === `/v1/sprites/${snapName}/checkpoint`) {
			return jsonResponse({ code: 'ckpt_failed', message: 'disk busy' }, { status: 500 })
		}
		if (req.method === 'POST' && req.path === `/v1/sprites/${snapName}/stop`) return jsonResponse({})
		throw new Error(`Unexpected request: ${req.method} ${req.path}`)
	})

	await assert.rejects(
		() => dispatch({ ...BASE_ENV, ORB_OPERATION: 'pause', ORB_SNAPSHOT_ID: 'proj-v3' }, { fetchImpl: failed.fetchImpl }),
		(err) => err instanceof SpritesApiError && err.code === 'ckpt_failed',
	)
	assert.deepEqual(failed.requests.find((r) => r.path === `/v1/sprites/${snapName}/stop`)?.body, { cold: true })
})
