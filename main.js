// main.js — Clean, Modular, Production-Ready WSaaS Server
require('dotenv').config();


// 🔥 GLOBAL CRASH PROTECTION — MUST BE TOP
process.on("uncaughtException", err => {
    console.error("UNCAUGHT EXCEPTION (IGNORED):", err?.message);
});




process.on("unhandledRejection", reason => {
    const msg = reason && reason.message ? reason.message : String(reason);

    const SAFE_IGNORE_ERRORS = [
        "Session closed",
        "Target closed",
        "Most likely the page has been closed",
        "Execution context was destroyed",
        "Cannot find context",
        "Protocol error (Runtime.callFunctionOn)"
    ];

    if (SAFE_IGNORE_ERRORS.some(x => msg.includes(x))) {
        console.warn("IGNORED puppeteer rejection:", msg);
        return; // ← একদম চুপ
    }

    console.error("UNHANDLED REJECTION:", reason);
});





async function safeDestroy(client) {
    if (!client) return;
    try { client.removeAllListeners(); } catch {}
    try { await client.pupPage?.close().catch(() => {}); } catch {}
    try { await client.destroy().catch(() => {}); } catch {}
}

const express = require('express');
const cors = require('cors');
const qrcode = require('qrcode');
const { Client, LocalAuth } = require('whatsapp-web.js');
const mysql = require('mysql2/promise');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());
app.use(cors());

/* ---------------- CONFIG ---------------- */
const PORT = parseInt(process.env.PORT || "3000", 10);
const DB_CONFIG = {
    host: process.env.DB_HOST || "localhost",
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASS || "",
    database: process.env.DB_NAME || "wsaas",
    waitForConnections: true,
    connectionLimit: parseInt(process.env.DB_CONN_LIMIT || "10", 10)
};
const HEADLESS = (process.env.HEADLESS || "true").toLowerCase() === "true";
const BULK_CONCURRENCY = parseInt(process.env.BULK_CONCURRENCY || "5", 10);
const BULK_BATCH_DELAY_MS = parseInt(process.env.BULK_BATCH_DELAY_MS || "100", 10);
const BULK_MAX_RETRIES = parseInt(process.env.BULK_MAX_RETRIES || "2", 10);
const QR_WAIT_MS = parseInt(process.env.QR_WAIT_MS || "6000", 10);

/* ---------------- DB INIT ---------------- */
let db = null;

async function initDB() {
    try {
        db = mysql.createPool(DB_CONFIG);
        console.log("DB pool created");
    } catch (err) {
        console.error("DB init error:", err);
        process.exit(1);
    }
}

async function dbQuery(sql, params = []) {
    if (!db) throw new Error("DB not initialized");
    const [rows] = await db.query(sql, params);
    return rows;
}

/* ---------------- RUNTIME: clients ---------------- */
const clients = {}; // { clientId: { client, ready, qrListeners, lastSeen } }

/* ---------------- UTIL ---------------- */
function createSemaphore(limit) {
    let active = 0;
    const queue = [];
    return {
        async acquire() {
            if (active < limit) return active++;
            await new Promise(res => queue.push(res));
            active++;
        },
        release() {
            active--;
            if (queue.length) queue.shift()();
        }
    };
	
	
	
	
	
	

}

const bulkSemaphore = createSemaphore(BULK_CONCURRENCY);



/* ---------------- SAFE IGNORE (GLOBAL) ---------------- */
const SAFE_IGNORE_ERRORS = [
    "Session closed",
    "Target closed",
    "Most likely the page has been closed",
    "Execution context was destroyed",
    "Cannot find context",
    "Protocol error (Runtime.callFunctionOn)"
];

function ignoreIfSafe(err) {
    const msg = err && err.message ? err.message : String(err || "");
    return SAFE_IGNORE_ERRORS.some(s => msg.includes(s));
}

const safe = fn => async (...args) => {
    try {
        await fn(...args);
    } catch (err) {
        if (ignoreIfSafe(err)) {
            console.warn("IGNORED puppeteer error:", err?.message || err);
        } else {
            console.error("EVENT ERROR:", err && err.stack ? err.stack : err);
        }
    }
};




/* ---------------- MESSAGE LIMIT CHECK ---------------- */
async function checkMessageLimit(tenantId, needed = 1) {
    const pkg = await dbQuery(`
        SELECT p.message_limit 
        FROM tenants t
        JOIN packages p ON p.id = t.package_id
        WHERE t.id=? LIMIT 1
    `, [tenantId]);

    const limit = pkg.length ? parseInt(pkg[0].message_limit) : 0;

    if (limit === 0) {
        return { allowed: true, remaining: Infinity, used: 0 };
    }

    const single = await dbQuery(`SELECT COUNT(*) AS c FROM messages_log WHERE tenant_id=?`, [tenantId]);
    const bulk = await dbQuery(`
        SELECT COUNT(*) AS c 
        FROM bulk_results 
        WHERE tenant_id=? AND status IN ('sent','delivered','read')
    `, [tenantId]);

    const used = parseInt(single[0].c) + parseInt(bulk[0].c);
    const remaining = limit - used;

    return { allowed: remaining >= needed, remaining, used };
}

/* ---------------- HELPERS ---------------- */
async function getApiKeyRow(api_key) {
    const rows = await dbQuery(`SELECT * FROM api_keys WHERE api_key=? LIMIT 1`, [api_key]);
    return rows.length ? rows[0] : null;
}

async function getDeviceById(id) {
    const rows = await dbQuery(`SELECT * FROM devices WHERE id=? LIMIT 1`, [id]);
    return rows.length ? rows[0] : null;
}

/* ---------------- WHATSAPP INSTANCE STARTER ---------------- */
async function startInstance(clientId, deviceId) {
    if (!clientId) throw new Error("clientId required");

    if (clients[clientId]?.client) {
        return clients[clientId];
    }

    clients[clientId] = {
        client: null,
        ready: false,
        qrListeners: [],
        lastSeen: null
    };

    const waClient = new Client({
        authStrategy: new LocalAuth({ clientId }),
        puppeteer: {
            headless: HEADLESS,
            args: [
                "--no-sandbox",
                "--disable-gpu",
                "--disable-dev-shm-usage",
                "--disable-setuid-sandbox",
                "--window-size=1920,1080"
            ]
        }
    });

    clients[clientId].client = waClient;

    /* QR Event */
    waClient.on("qr", async qr => {
        try {
            const png = await qrcode.toDataURL(qr);
            await dbQuery("UPDATE devices SET qr=?, status='pending' WHERE id=?", [png, deviceId]);

            const runtime = clients[clientId];
            if (runtime?.qrListeners) {
                runtime.qrListeners.forEach(fn => { try { fn(qr); } catch {} });
                runtime.qrListeners = [];
            }
        } catch (err) {
            console.error("QR error:", err);
        }
    });

waClient.on("authenticated", () => {
    console.log(`[AUTHENTICATED] ${clientId}`);
});

waClient.on("auth_failure", msg => {
    console.log(`[AUTH FAILURE] ${clientId} => ${msg}`);
});

 


/* Attach puppeteer page once browser opens */
waClient.on('browserPage', page => {
    clients[clientId].client.pupPage = page;

    console.log(`[BROWSER PAGE ATTACHED] ${clientId}`);

    // Ensure we are accessing the correct main frame
    page.on('framenavigated', frame => {
        try {
            if (frame.url().includes("web.whatsapp.com")) {
                console.log(`[FRAME NAVIGATED MAIN WA] ${clientId}`);
            }
        } catch {}
    });
});




    /* READY Event */
   waClient.on("ready", async () => {
    console.log(`[READY EVENT FIRED] ${clientId}`);

    clients[clientId].ready = true;
    clients[clientId].lastSeen = new Date();

    await dbQuery(
        "UPDATE devices SET status='connected', qr='', last_online=NOW() WHERE id=?",
        [deviceId]
    );
});


 
/* DISCONNECT Event (Safe, Crash-Proof) */
waClient.on("disconnected", safe(async (reason) => {

    console.warn(`🔴 WA DISCONNECTED (${clientId}):`, reason);

    // -----------------------------------------
    // 1) FORCE CLEAR browser storage (MUST HAPPEN BEFORE destroy)
    // -----------------------------------------
    try {
        const page = clients[clientId]?.client?.pupPage;
        if (page) {
            console.log(`[DISCONNECT STORAGE CLEAR] ${clientId}`);

            await page.evaluate(() => {
                try { localStorage.clear(); } catch(e) {}
                try { sessionStorage.clear(); } catch(e) {}
                try {
                    const dbs = ['WWebJS', 'wwebjs_auth', 'wwebjs-session', 'wwebjs-localstorage'];
                    dbs.forEach(n => {
                        try { indexedDB.deleteDatabase(n); } catch(e) {}
                    });
                } catch(e) {}
            });
        }
    } catch (err) {
        console.log("Storage clear on disconnect failed:", err?.message);
    }

    // -----------------------------------------
    // 2) Update DB
    // -----------------------------------------
    try {
        await dbQuery(
            "UPDATE devices SET status='disconnected', qr='' WHERE id=?",
            [deviceId]
        );
    } catch (e) {
        console.warn("DB update on disconnect failed:", e?.message || e);
    }

    // -----------------------------------------
    // 3) Check logout/auth-expired scenario
    // -----------------------------------------
    const r = String(reason || "").toUpperCase();
    const isAuthLogout = (
        r.includes("LOGOUT") ||
        r.includes("AUTH") ||
        r.includes("EXPIRED")
    );

    if (isAuthLogout) {
        console.log(`🧹 LOGOUT detected — removing LocalAuth for ${clientId}`);

        try {
            const base = path.join(process.cwd(), ".wwebjs_auth");
            if (fs.existsSync(base)) {
                for (const dir of fs.readdirSync(base)) {
                    if (dir.includes(clientId)) {
                        fs.rmSync(path.join(base, dir), { recursive: true, force: true });
                    }
                }
            }
        } catch (e) {
            console.warn("LocalAuth cleanup failed:", e?.message || e);
        }
    }

    // -----------------------------------------
    // 4) Destroy instance (AFTER clearing)
    // -----------------------------------------
    await safeDestroy(waClient);

    // -----------------------------------------
    // 5) Remove from runtime
    // -----------------------------------------
    delete clients[clientId];

    // -----------------------------------------
    // 6) Normal disconnect, no auto restart
    // -----------------------------------------
    if (!isAuthLogout) {
        console.log(`⚠ Non-logout disconnect for ${clientId} — no auto-restart.`);
    }
}));

   try {
    await waClient.initialize();
} catch (err) {
    if (ignoreIfSafe(err)) {
        console.warn(`IGNORED INIT ERROR (${clientId}):`, err?.message);
    } else {
        console.error(`INIT FAILED (${clientId}):`, err?.message || err);
    }

    // cleanup broken instance
    await safeDestroy(waClient);
    delete clients[clientId];

    return null; // stop crash completely
}
return clients[clientId];

}

/* ---------------- BULK WORKER ---------------- */
async function processBulkJob(jobRow) {
    const jobId = jobRow.id;
    const clientId = jobRow.client_id;
    const tenantId = jobRow.tenant_id;
    const numbers = JSON.parse(jobRow.numbers_json || "[]");
    const message = jobRow.message;

    await dbQuery(`UPDATE bulk_jobs SET status='processing', total=?, started_at=NOW() WHERE id=?`, [numbers.length, jobId]);

    for (const number of numbers) {
        await bulkSemaphore.acquire();
        (async () => {
            try {
                const runtime = clients[clientId];
             if (!runtime?.client) {
    const device = await dbQuery("SELECT id FROM devices WHERE client_id=?", [clientId]);

    if (device.length) {
        const started = await startInstance(clientId, device[0].id);

        // ❗ যদি startInstance() null ফেরত দেয় → এই job safe fail হবে
        if (!started || !clients[clientId]?.client) {
            await dbQuery(`
                INSERT INTO bulk_results (job_id, tenant_id, phone, status, error)
                VALUES (?, ?, ?, 'failed', 'Device offline')
            `, [jobId, tenantId, number]);

            await dbQuery("UPDATE bulk_jobs SET failed_count = failed_count + 1 WHERE id=?", [jobId]);
            bulkSemaphore.release();
            return;
        }

        // instance alive হলে 1 সেকেন্ড wait
        await new Promise(r => setTimeout(r, 1000));
    }
}


                const msg = await clients[clientId].client.sendMessage(`${number}@c.us`, message);
                const msgId = msg?.id?._serialized || null;

                await dbQuery(`
                    INSERT INTO bulk_results (job_id, tenant_id, phone, status, message_id)
                    VALUES (?, ?, ?, 'pending', ?)
                `, [jobId, tenantId, number, msgId]);

            } catch (err) {
                await dbQuery(`
                    INSERT INTO bulk_results (job_id, tenant_id, phone, status, error)
                    VALUES (?, ?, ?, 'failed', ?)
                `, [jobId, tenantId, number, err?.message || "unknown"]);
            } finally {
                bulkSemaphore.release();
            }
        })();
    }

    /* Finalize when pending = 0 */
    const waitFinish = setInterval(async () => {
        const pending = await dbQuery(`
            SELECT COUNT(*) AS c FROM bulk_results WHERE job_id=? AND status='pending'
        `, [jobId]);

        if (pending[0].c === 0) {
            await dbQuery("UPDATE bulk_jobs SET status='done', finished_at=NOW() WHERE id=?", [jobId]);
            clearInterval(waitFinish);
        }
    }, 500);
}

/* ---------------- EXPORT GLOBAL CONTEXT ---------------- */
global.dbQuery = dbQuery;
global.getApiKeyRow = getApiKeyRow;
global.getDeviceById = getDeviceById;
global.startInstance = startInstance;
global.clients = clients;
global.QR_WAIT_MS = QR_WAIT_MS;
global.checkMessageLimit = checkMessageLimit;
global.processBulkJob = processBulkJob;

/* ---------------- LOAD ROUTES ---------------- */
app.use(require('./routes/deviceRoutes')(global));
app.use(require('./routes/sendRoutes')(global));
app.use(require('./routes/bulkRoutes')(global));

/* ---------------- SERVER START ---------------- */
(async () => {
    await initDB();

    // restore connected devices
    const rows = await dbQuery("SELECT id, client_id FROM devices WHERE status='connected'");
    for (const d of rows) {
        try { await startInstance(d.client_id, d.id); } catch {}
    }

    app.listen(PORT, () => console.log(`WSaaS Server running on ${PORT}`));
})();
