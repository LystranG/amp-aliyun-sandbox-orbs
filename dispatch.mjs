#!/usr/bin/env node
// dispatch.mjs
import { Sandbox } from 'e2b'

const {
        ORB_OPERATION,
        ORB_ID,
        ORB_TOKEN,
        AMP_URL,
        E2B_TEMPLATE,
        AGENTICFS_AP_ADDR,
        AGENTICFS_MOUNT_DIR = '/home/user/workspace',
        AGENTICFS_USER_ID = '1000',
        AGENTICFS_GROUP_ID = '1000',
        SANDBOX_VPC_ID,
        SANDBOX_SECURITY_GROUP_ID,
        SANDBOX_VSWITCH_ID,
        SANDBOX_ROLE_ARN,
} = process.env

const queryMetadata = { orbId: ORB_ID }
const [existing] = await Sandbox.list({
        query: { metadata: queryMetadata, state: ['running', 'paused'] },
}).nextItems()

if (ORB_OPERATION === 'spawn') {
        const timeoutMs = 60 * 60 * 1000
        const createMetadata = { ...queryMetadata }

        if (AGENTICFS_AP_ADDR) {
                const apBase = AGENTICFS_AP_ADDR.endsWith(':/')
                        ? AGENTICFS_AP_ADDR
                        : `${AGENTICFS_AP_ADDR.replace(/\/+$/, '')}:/`
                const subdir = `orb-${ORB_ID.replace(/[^a-zA-Z0-9_-]/g, '_')}`

                createMetadata['fc.sandbox.storage.agenticfs'] = JSON.stringify({
                        userID: Number(AGENTICFS_USER_ID),
                        groupID: Number(AGENTICFS_GROUP_ID),
                        mountPoints: [
                                {
                                        serverAddr: `${apBase}${subdir}`,
                                        mountDir: AGENTICFS_MOUNT_DIR,
                                },
                        ],
                })
                createMetadata['fc.sandbox.network.vpc'] = JSON.stringify({
                        vpcId: SANDBOX_VPC_ID,
                        securityGroupId: SANDBOX_SECURITY_GROUP_ID,
                        vSwitchIds: [SANDBOX_VSWITCH_ID],
                })
                createMetadata['fc.sandbox.auth.role'] = SANDBOX_ROLE_ARN
        }

        const sandbox = existing
                ? await Sandbox.connect(existing.sandboxId, { timeoutMs })
                : await Sandbox.create(E2B_TEMPLATE, {
                        metadata: createMetadata,
                        timeoutMs,
                        lifecycle: { onTimeout: 'kill' },
                })
        const envs = { ORB_TOKEN }
        if (AMP_URL) envs.AMP_URL = AMP_URL
        const bootstrap = await sandbox.commands.run('amp orb bootstrap', {
                user: 'user', envs, background: true, timeoutMs: 0,
        })
        await bootstrap.disconnect()
} else if ((ORB_OPERATION === 'pause' || ORB_OPERATION === 'delete') && existing) {
        // shortcut: delete does not remove orb-<id> subdir on AgenticFS; add cleanup when NAS is mounted on host or via NAS API
        await Sandbox.kill(existing.sandboxId)
}
