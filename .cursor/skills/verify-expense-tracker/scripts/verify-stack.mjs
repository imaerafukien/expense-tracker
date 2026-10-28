#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';

const ROOT_DIR = process.cwd();
const RUNTIME_DIR = path.join(ROOT_DIR, '.verify-runtime');
const PIDS_FILE = path.join(RUNTIME_DIR, 'pids.json');
const ARTIFACTS_DIR = path.join(ROOT_DIR, 'artifacts', 'verify-expense-tracker');

const REQUIRED_PORTS = [
    { name: 'vite', port: 5173 },
    { name: 'mcp', port: 8080 },
    { name: 'firestore', port: 8088 },
    { name: 'auth', port: 9099 }
];

function isPortListening(port, host = '127.0.0.1', timeoutMs = 1000) {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        let settled = false;
        const done = (result) => {
            if (!settled) {
                settled = true;
                socket.destroy();
                resolve(result);
            }
        };
        socket.setTimeout(timeoutMs);
        socket.once('connect', () => done(true));
        socket.once('timeout', () => done(false));
        socket.once('error', () => done(false));
        socket.connect(port, host);
    });
}

function isPidAlive(pid) {
    if (!pid || typeof pid !== 'number') return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

function killPidTree(pid) {
    if (!pid) return;
    try {
        if (process.platform === 'win32') {
            execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
            try {
                process.kill(-pid, 'SIGTERM');
            } catch {
                process.kill(pid, 'SIGTERM');
            }
        }
    } catch {
        // Process already exited
    }
}

async function checkHttpOk(url, timeoutMs = 2500, headers = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { signal: controller.signal, headers });
        const text = await res.text();
        return { ok: res.ok, status: res.status, body: text };
    } catch (err) {
        return { ok: false, status: 0, error: String(err) };
    } finally {
        clearTimeout(timer);
    }
}

async function runDoctor() {
    const pidsRecord = fs.existsSync(PIDS_FILE)
        ? JSON.parse(fs.readFileSync(PIDS_FILE, 'utf8'))
        : null;

    const portStates = {};
    for (const item of REQUIRED_PORTS) {
        const up =
            (await isPortListening(item.port, '127.0.0.1')) ||
            (await isPortListening(item.port, '::1'));
        portStates[item.name] = { port: item.port, listening: up };
    }

    const mcpHealth = await checkHttpOk('http://127.0.0.1:8080/health');
    const viteHealth = await checkHttpOk('http://localhost:5173');
    const authHealth = await checkHttpOk('http://127.0.0.1:9099/');
    const firestoreHealth = await checkHttpOk('http://127.0.0.1:8088/');

    const ownedByUs = Boolean(
        pidsRecord &&
            pidsRecord.processes &&
            Object.values(pidsRecord.processes).every((p) => isPidAlive(p.pid))
    );

    const allHealthy =
        ownedByUs &&
        mcpHealth.ok &&
        viteHealth.ok &&
        authHealth.ok &&
        firestoreHealth.ok;

    const report = {
        ok: allHealthy,
        ownedByVerificationRun: ownedByUs,
        runtimeFile: fs.existsSync(PIDS_FILE) ? PIDS_FILE : null,
        artifactsDir: ARTIFACTS_DIR,
        ports: portStates,
        endpoints: {
            vite: { url: 'http://localhost:5173', ok: viteHealth.ok, status: viteHealth.status },
            mcp: { url: 'http://127.0.0.1:8080/health', ok: mcpHealth.ok, status: mcpHealth.status },
            authEmulator: { url: 'http://127.0.0.1:9099/', ok: authHealth.ok, status: authHealth.status },
            firestoreEmulator: {
                url: 'http://127.0.0.1:8088/',
                ok: firestoreHealth.ok,
                status: firestoreHealth.status
            }
        }
    };

    console.log(JSON.stringify(report, null, 2));
    process.exit(allHealthy ? 0 : 1);
}

function spawnDetachedService(name, commandLine, extraEnv = {}) {
    const logPath = path.join(RUNTIME_DIR, `${name}.log`);
    if (process.platform === 'win32') {
        const envSetters = Object.entries(extraEnv)
            .map(([k, v]) => `set "${k}=${v}" && `)
            .join('');
        const cmdScriptPath = path.join(RUNTIME_DIR, `run-${name}.cmd`);
        fs.writeFileSync(
            cmdScriptPath,
            `@echo off\r\ncd /d "${ROOT_DIR}"\r\n${envSetters}${commandLine} > "${logPath}" 2>&1\r\n`
        );
        try {
            const psCmd = `
$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = 'cmd.exe /c "${cmdScriptPath}"'
    CurrentDirectory = '${ROOT_DIR}'
}
if ($res.ReturnValue -ne 0) { throw "WMI Create failed with $($res.ReturnValue)" }
Write-Output $res.ProcessId
`;
            const out = execFileSync(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', psCmd],
                { encoding: 'utf8' }
            ).trim();
            const pid = Number(out.split(/\r?\n/).pop().trim());
            if (pid > 0) {
                return { pid, logPath };
            }
        } catch {
            // Fall through to standard detached spawn
        }
    }

    const outFd = fs.openSync(logPath, 'w');
    const isWin = process.platform === 'win32';
    const child = spawn(isWin ? 'cmd.exe' : 'sh', isWin ? ['/c', commandLine] : ['-c', commandLine], {
        cwd: ROOT_DIR,
        env: { ...process.env, ...extraEnv },
        detached: true,
        stdio: ['ignore', outFd, outFd],
        windowsHide: true
    });
    child.unref();
    return { pid: child.pid, logPath };
}

async function runLaunch(keepAlive = false) {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });

    if (fs.existsSync(PIDS_FILE)) {
        const existing = JSON.parse(fs.readFileSync(PIDS_FILE, 'utf8'));
        const allAlive =
            existing?.processes &&
            Object.values(existing.processes).every((p) => isPidAlive(p.pid));
        if (allAlive) {
            return await runDoctor();
        }
    }

    for (const item of REQUIRED_PORTS) {
        const inUse =
            (await isPortListening(item.port, '127.0.0.1')) ||
            (await isPortListening(item.port, '::1'));
        if (inUse) {
            console.error(
                JSON.stringify(
                    {
                        ok: false,
                        error: `Port ${item.port} (${item.name}) is already in use by a process not started by verify-stack. Refusing to double-drive a shared instance.`
                    },
                    null,
                    2
                )
            );
            process.exit(1);
        }
    }

    const processes = {};
    try {
        processes.emulators = spawnDetachedService(
            'emulators',
            'npx firebase emulators:start --only firestore,auth,storage --project meowie-accounts-b85ee'
        );

        processes.mcp = spawnDetachedService(
            'mcp',
            'npm --prefix mcp-server run dev',
            {
                PORT: '8080',
                NODE_ENV: 'development',
                USE_FIREBASE_EMULATORS: 'true',
                FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
                FIRESTORE_EMULATOR_HOST: '127.0.0.1:8088',
                GOOGLE_CLOUD_PROJECT: 'meowie-accounts-b85ee'
            }
        );

        processes.vite = spawnDetachedService(
            'vite',
            'npx vite --port 5173 --strictPort',
            {
                VITE_USE_FIREBASE_EMULATOR: 'true',
                VITE_MCP_SERVER_URL: 'http://localhost:8080'
            }
        );

        fs.writeFileSync(
            PIDS_FILE,
            JSON.stringify({ startedAt: new Date().toISOString(), processes }, null, 2)
        );

        const deadline = Date.now() + 60000;
        while (Date.now() < deadline) {
            const mcpHealth = await checkHttpOk('http://127.0.0.1:8080/health', 1500);
            const viteHealth = await checkHttpOk('http://localhost:5173', 1500);
            const authHealth = await checkHttpOk('http://127.0.0.1:9099/', 1500);
            const firestoreHealth = await checkHttpOk('http://127.0.0.1:8088/', 1500);
            if (mcpHealth.ok && viteHealth.ok && authHealth.ok && firestoreHealth.ok) {
                if (keepAlive) {
                    console.log(JSON.stringify({ ok: true, status: 'READY', processes }, null, 2));
                    setInterval(() => {}, 60000);
                    return;
                }
                return await runDoctor();
            }
            await new Promise((r) => setTimeout(r, 1000));
        }

        throw new Error('Timed out waiting 60s for emulators, mcp-server, and Vite to become ready.');
    } catch (err) {
        const logs = {};
        for (const [name, proc] of Object.entries(processes)) {
            killPidTree(proc.pid);
            if (proc.logPath && fs.existsSync(proc.logPath)) {
                logs[name] = fs.readFileSync(proc.logPath, 'utf8').slice(-800);
            }
        }
        fs.rmSync(PIDS_FILE, { force: true });
        console.error(JSON.stringify({ ok: false, error: String(err), logs }, null, 2));
        process.exit(1);
    }
}

async function runCleanup() {
    const killed = [];
    if (fs.existsSync(PIDS_FILE)) {
        const record = JSON.parse(fs.readFileSync(PIDS_FILE, 'utf8'));
        for (const [name, proc] of Object.entries(record.processes || {})) {
            if (proc?.pid) {
                killPidTree(proc.pid);
                killed.push({ name, pid: proc.pid });
            }
        }
    }
    fs.rmSync(RUNTIME_DIR, { recursive: true, force: true });
    console.log(
        JSON.stringify(
            {
                ok: true,
                cleanedRuntimeDir: RUNTIME_DIR,
                killedProcesses: killed,
                preservedArtifactsDir: ARTIFACTS_DIR,
                artifactsExist: fs.existsSync(ARTIFACTS_DIR)
            },
            null,
            2
        )
    );
}

async function runFirestoreQuery(subpath = 'users') {
    const cleanPath = subpath.replace(/^\/+/, '');
    const url = `http://127.0.0.1:8088/v1/projects/meowie-accounts-b85ee/databases/(default)/documents/${cleanPath}`;
    const res = await checkHttpOk(url, 4000, { Authorization: 'Bearer owner' });
    if (!res.ok) {
        console.error(JSON.stringify({ ok: false, url, status: res.status, error: res.body }, null, 2));
        process.exit(1);
    }
    console.log(res.body);
}

const cmd = process.argv[2];
const flag = process.argv[3];
if (cmd === 'launch') {
    await runLaunch(flag === '--keep-alive');
} else if (cmd === 'doctor') {
    await runDoctor();
} else if (cmd === 'cleanup') {
    await runCleanup();
} else if (cmd === 'firestore-query') {
    await runFirestoreQuery(process.argv[3] || 'users');
} else {
    console.error('Usage: node .cursor/skills/verify-expense-tracker/scripts/verify-stack.mjs <launch|doctor|firestore-query|cleanup>');
    process.exit(1);
}
