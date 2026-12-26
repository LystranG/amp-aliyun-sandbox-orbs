#!/usr/bin/env node
// dispatch.mjs
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { Sandbox } from 'e2b'

const SPAWN_TIMEOUT_MS = 60 * 60 * 1000
const CLEANUP_SANDBOX_TIMEOUT_MS = 5 * 60 * 1000
const CLEANUP_COMMAND_TIMEOUT_MS = 4 * 60 * 1000
const CLEANUP_MOUNT_DIR = '/mnt/agenticfs-cleanup'
const DEFAULT_CLEANUP_TEMPLATE = 'orb-cleaner'

function resolveAgenticfsPaths(apAddr, orbId) {
	const trimmed = apAddr.trim()
	const sepIndex = trimmed.indexOf(':/')
	const rootServerAddr =
		sepIndex !== -1
			? `${trimmed.slice(0, sepIndex)}:${trimmed.slice(sepIndex + 1).replace(/\/+$/, '') || '/'}`
			: `${trimmed.replace(/[:/]+$/, '')}:/`
	const subdir = `orb-${orbId.replace(/[^a-zA-Z0-9_-]/g, '_')}`
	const orbServerAddr = rootServerAddr.endsWith(':/')
		? `${rootServerAddr}${subdir}`
		: `${rootServerAddr}/${subdir}`
	return { rootServerAddr, orbServerAddr, subdir }
}

function buildAgenticfsMetadata(env, serverAddr, mountDir) {
	return {
		'fc.sandbox.storage.agenticfs': JSON.stringify({
			userID: Number(env.AGENTICFS_USER_ID || '1000'),
			groupID: Number(env.AGENTICFS_GROUP_ID || '1000'),
			mountPoints: [{ serverAddr, mountDir }],
		}),
		'fc.sandbox.network.vpc': JSON.stringify({
			vpcId: env.SANDBOX_VPC_ID,
			securityGroupId: env.SANDBOX_SECURITY_GROUP_ID,
			vSwitchIds: [env.SANDBOX_VSWITCH_ID],
		}),
		'fc.sandbox.auth.role': env.SANDBOX_ROLE_ARN,
	}
}

async function cleanupAgenticfsSubdir(env, sandboxClient) {
	const { rootServerAddr, subdir } = resolveAgenticfsPaths(env.AGENTICFS_AP_ADDR, env.ORB_ID)
	const cleanupTemplate = env.E2B_CLEANUP_TEMPLATE?.trim() || DEFAULT_CLEANUP_TEMPLATE
	const cleanupSandbox = await sandboxClient.create(cleanupTemplate, {
		metadata: {
			// Omit `orbId` so concurrent Sandbox.list queries never match this cleanup sandbox.
			purpose: 'agenticfs-cleanup',
			cleanupOrbId: env.ORB_ID,
			...buildAgenticfsMetadata(env, rootServerAddr, CLEANUP_MOUNT_DIR),
		},
		timeoutMs: CLEANUP_SANDBOX_TIMEOUT_MS,
		lifecycle: { onTimeout: 'kill' },
	})

	const target = `${CLEANUP_MOUNT_DIR}/${subdir}`
	const cleanupCmd = [
		'set -eu',
		`target='${target}'`,
		'if [ -e "$target" ] || [ -L "$target" ]; then',
		'  rm -rf -- "$target" 2>/dev/null || {',
		'    chmod -R u+rwX -- "$target" 2>/dev/null || true',
		'    rm -rf -- "$target"',
		'  }',
		'fi',
	].join('\n')

	try {
		await cleanupSandbox.commands.run(cleanupCmd, {
			user: 'root',
			shell: ['/bin/sh', '-c'],
			timeoutMs: CLEANUP_COMMAND_TIMEOUT_MS,
		})
	} finally {
		await sandboxClient.kill(cleanupSandbox.sandboxId).catch((err) => {
			console.error(`Failed to kill cleanup sandbox ${cleanupSandbox.sandboxId}:`, err)
		})
	}
}

export async function dispatch(env = process.env, sandboxClient = Sandbox) {
	const { ORB_OPERATION, ORB_ID, ORB_TOKEN, AMP_URL, E2B_TEMPLATE, AGENTICFS_AP_ADDR } = env
	if (typeof ORB_ID !== 'string' || !ORB_ID.trim()) {
		throw new Error('ORB_ID is required')
	}

	const queryMetadata = { orbId: ORB_ID }
	const existingSandboxes = await sandboxClient
		.list({ query: { metadata: queryMetadata, state: ['running', 'paused'] } })
		.nextItems()

	if (ORB_OPERATION === 'spawn') {
		const createMetadata = { ...queryMetadata }
		if (AGENTICFS_AP_ADDR?.trim()) {
			const { orbServerAddr } = resolveAgenticfsPaths(AGENTICFS_AP_ADDR, ORB_ID)
			Object.assign(
				createMetadata,
				buildAgenticfsMetadata(env, orbServerAddr, env.AGENTICFS_MOUNT_DIR || '/home/user/workspace'),
			)
		}

		const [existing] = existingSandboxes
		const sandbox = existing
			? await sandboxClient.connect(existing.sandboxId, { timeoutMs: SPAWN_TIMEOUT_MS })
			: await sandboxClient.create(E2B_TEMPLATE, {
					metadata: createMetadata,
					timeoutMs: SPAWN_TIMEOUT_MS,
					lifecycle: { onTimeout: 'kill' },
				})
		const envs = { ORB_TOKEN, ...(AMP_URL ? { AMP_URL } : {}) }
		const bootstrap = await sandbox.commands.run('amp orb bootstrap', {
			user: 'user',
			envs,
			background: true,
			timeoutMs: 0,
		})
		await bootstrap.disconnect()
	} else if (ORB_OPERATION === 'pause' || ORB_OPERATION === 'delete') {
		for (const sandbox of existingSandboxes) {
			await sandboxClient.kill(sandbox.sandboxId)
		}
		if (ORB_OPERATION === 'delete' && AGENTICFS_AP_ADDR?.trim()) {
			await cleanupAgenticfsSubdir(env, sandboxClient)
		}
	}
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
	await dispatch()
}
