import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { dispatch } from './dispatch.mjs'

const BASE_ENV = {
	ORB_ID: 'amp-thread-123',
	ORB_TOKEN: 'tok_test',
	E2B_TEMPLATE: 'tpl_amp_orb',
	AGENTICFS_AP_ADDR: 'ap-123.fs-456.cn-shanghai.nas.aliyuncs.com:/',
	SANDBOX_VPC_ID: 'vpc-123',
	SANDBOX_SECURITY_GROUP_ID: 'sg-123',
	SANDBOX_VSWITCH_ID: 'vsw-123',
	SANDBOX_ROLE_ARN: 'acs:ram::123456:role/sandbox-role',
}

function createFakeClient({ existing = [], onRun, onKill } = {}) {
	const calls = []
	let createdCount = 0

	const client = {
		list(opts) {
			calls.push({ type: 'list', opts })
			return { async nextItems() { return existing } }
		},
		async create(template, opts) {
			const sandboxId = `sbx_${++createdCount}`
			calls.push({ type: 'create', sandboxId, template, opts })
			return {
				sandboxId,
				commands: {
					async run(cmd, runOpts) {
						calls.push({ type: 'run', sandboxId, cmd, opts: runOpts })
						if (onRun) return await onRun(cmd, runOpts)
						return { exitCode: 0, async disconnect() {} }
					},
				},
			}
		},
		async kill(sandboxId) {
			calls.push({ type: 'kill', sandboxId })
			if (onKill) return await onKill(sandboxId)
			return true
		},
	}

	return { client, calls }
}

test('delete kills running sandbox first, then cleans AgenticFS subdir using orb-cleaner', async () => {
	const { client, calls } = createFakeClient({ existing: [{ sandboxId: 'sbx_live' }] })

	await dispatch({ ...BASE_ENV, ORB_OPERATION: 'delete' }, client)

	assert.deepEqual(
		calls.map((c) => c.type),
		['list', 'kill', 'create', 'run', 'kill'],
	)
	const createCall = calls.find((c) => c.type === 'create')
	assert.equal(createCall.template, 'orb-cleaner')
	assert.equal(createCall.opts.metadata.orbId, undefined)
	assert.equal(createCall.opts.metadata.purpose, 'agenticfs-cleanup')
	assert.deepEqual(JSON.parse(createCall.opts.metadata['fc.sandbox.storage.agenticfs']), {
		userID: 1000,
		groupID: 1000,
		mountPoints: [
			{
				serverAddr: 'ap-123.fs-456.cn-shanghai.nas.aliyuncs.com:/',
				mountDir: '/mnt/agenticfs-cleanup',
			},
		],
	})

	const runCall = calls.find((c) => c.type === 'run')
	assert.equal(runCall.opts.user, 'root')
	assert.deepEqual(runCall.opts.shell, ['/bin/sh', '-c'])
	assert.match(runCall.cmd, /target='\/mnt\/agenticfs-cleanup\/orb-amp-thread-123'/)
})

test('delete still cleans AgenticFS when orb sandbox was already killed and respects E2B_CLEANUP_TEMPLATE', async () => {
	const { client, calls } = createFakeClient({ existing: [] })

	await dispatch(
		{
			...BASE_ENV,
			ORB_OPERATION: 'delete',
			E2B_CLEANUP_TEMPLATE: 'custom-cleaner',
			AGENTICFS_AP_ADDR: 'ap-123.fs-456.cn-shanghai.nas.aliyuncs.com:/team-a/',
			AGENTICFS_USER_ID: '',
			AGENTICFS_GROUP_ID: '',
		},
		client,
	)

	assert.deepEqual(
		calls.map((c) => c.type),
		['list', 'create', 'run', 'kill'],
	)
	const createCall = calls.find((c) => c.type === 'create')
	assert.equal(createCall.template, 'custom-cleaner')
	const agenticfs = JSON.parse(createCall.opts.metadata['fc.sandbox.storage.agenticfs'])
	assert.equal(agenticfs.userID, 1000)
	assert.equal(agenticfs.groupID, 1000)
	assert.equal(
		agenticfs.mountPoints[0].serverAddr,
		'ap-123.fs-456.cn-shanghai.nas.aliyuncs.com:/team-a',
	)
})

test('pause kills sandbox without running AgenticFS cleanup', async () => {
	const { client, calls } = createFakeClient({ existing: [{ sandboxId: 'sbx_live' }] })

	await dispatch({ ...BASE_ENV, ORB_OPERATION: 'pause' }, client)

	assert.deepEqual(
		calls.map((c) => c.type),
		['list', 'kill'],
	)
})

test('delete skips AgenticFS cleanup when AGENTICFS_AP_ADDR is unset', async () => {
	const { client, calls } = createFakeClient({ existing: [{ sandboxId: 'sbx_live' }] })
	const { AGENTICFS_AP_ADDR: _omit, ...envWithoutFs } = BASE_ENV

	await dispatch({ ...envWithoutFs, ORB_OPERATION: 'delete' }, client)

	assert.deepEqual(
		calls.map((c) => c.type),
		['list', 'kill'],
	)
})

test('delete always kills cleanup sandbox and preserves command error even if kill fails', async () => {
	const commandFailure = new Error('rm failed: permission denied')
	const { client, calls } = createFakeClient({
		onRun() {
			throw commandFailure
		},
		onKill() {
			throw new Error('secondary kill failure')
		},
	})

	await assert.rejects(
		() => dispatch({ ...BASE_ENV, ORB_OPERATION: 'delete' }, client),
		(err) => err === commandFailure,
	)
	assert.equal(
		calls.filter((c) => c.type === 'kill').length,
		1,
	)
})

test('rejects missing ORB_ID and sanitizes path traversal characters', async () => {
	const { client, calls } = createFakeClient()

	await assert.rejects(() => dispatch({ ...BASE_ENV, ORB_ID: '   ', ORB_OPERATION: 'delete' }, client), /ORB_ID is required/)
	assert.equal(calls.length, 0)

	await dispatch({ ...BASE_ENV, ORB_ID: '../../escape', ORB_OPERATION: 'delete' }, client)
	const runCall = calls.find((c) => c.type === 'run')
	assert.match(runCall.cmd, /target='\/mnt\/agenticfs-cleanup\/orb-______escape'/)
})

test('generated cleanup command removes read-only trees, keeps sibling dirs, and is idempotent', async () => {
	const { client, calls } = createFakeClient()
	await dispatch({ ...BASE_ENV, ORB_OPERATION: 'delete' }, client)

	const runCall = calls.find((c) => c.type === 'run')
	const tempRoot = mkdtempSync(join(tmpdir(), 'agenticfs-cleanup-test-'))
	try {
		const targetDir = join(tempRoot, 'orb-amp-thread-123')
		const readonlySubdir = join(targetDir, 'readonly-cache')
		const siblingDir = join(tempRoot, 'orb-amp-other-999')

		mkdirSync(readonlySubdir, { recursive: true })
		writeFileSync(join(readonlySubdir, 'mod.txt'), 'data')
		chmodSync(join(readonlySubdir, 'mod.txt'), 0o444)
		chmodSync(readonlySubdir, 0o555)

		mkdirSync(siblingDir, { recursive: true })
		writeFileSync(join(siblingDir, 'keep.txt'), 'keep')

		const rewrittenCmd = runCall.cmd.replace('/mnt/agenticfs-cleanup', tempRoot)
		execFileSync(runCall.opts.shell[0], [...runCall.opts.shell.slice(1), rewrittenCmd])

		assert.equal(existsSync(targetDir), false)
		assert.equal(existsSync(join(siblingDir, 'keep.txt')), true)

		// Repeating delete when directory is already gone must succeed idempotently.
		execFileSync(runCall.opts.shell[0], [...runCall.opts.shell.slice(1), rewrittenCmd])
	} finally {
		rmSync(tempRoot, { recursive: true, force: true })
	}
})

test('spawn mounts per-orb subdir and starts amp orb bootstrap in background', async () => {
	const { client, calls } = createFakeClient()

	await dispatch({ ...BASE_ENV, ORB_OPERATION: 'spawn' }, client)

	const createCall = calls.find((c) => c.type === 'create')
	assert.equal(createCall.template, 'tpl_amp_orb')
	assert.deepEqual(JSON.parse(createCall.opts.metadata['fc.sandbox.storage.agenticfs']).mountPoints, [
		{
			serverAddr: 'ap-123.fs-456.cn-shanghai.nas.aliyuncs.com:/orb-amp-thread-123',
			mountDir: '/home/user/workspace',
		},
	])
	const runCall = calls.find((c) => c.type === 'run')
	assert.equal(runCall.cmd, 'amp orb bootstrap')
	assert.equal(runCall.opts.background, true)
})
