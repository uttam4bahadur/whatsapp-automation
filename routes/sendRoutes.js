// routes/sendRoutes.js
const express = require("express");
const router = express.Router();

module.exports = function (app) {

  const {
    dbQuery,
    getApiKeyRow,
    checkMessageLimit,
    startInstance,
    clients,
  } = app;

  router.post('/send', async (req, res) => {
    const { api_key, client_id, to, message } = req.body || {};

    if (!api_key || !client_id || !to || !message)
      return res.json({ status: 0, msg: "Missing fields" });

    try {
      const api = await getApiKeyRow(api_key);
      if (!api) return res.json({ status: 0, msg: "Invalid API Key" });

      const limit = await checkMessageLimit(api.tenant_id, 1);
      if (!limit.allowed)
        return res.json({ status: 0, msg: "MESSAGE_LIMIT_EXCEEDED", remaining: limit.remaining });

      const devRows = await dbQuery("SELECT * FROM devices WHERE client_id=?", [client_id]);
      if (!devRows.length) return res.json({ status: 0, msg: "Device not found" });

      const dev = devRows[0];
      if (dev.status !== "connected")
        return res.json({ status: 0, msg: "Device not connected" });

      let runtime = clients[client_id];
      if (!runtime?.client) {
        await startInstance(client_id, dev.id);
        runtime = clients[client_id];
      }

      const sent = await runtime.client.sendMessage(`${to}@c.us`, message);
      const msgId = sent?.id?._serialized || null;

      await dbQuery(
        "INSERT INTO messages_log (tenant_id, device_id, to_number, message, wa_msg_id, status) VALUES (?, ?, ?, ?, ?, 'sent')",
        [api.tenant_id, dev.id, to, message, msgId]
      );

      res.json({ status: 1, msg: "sent", message_id: msgId });

    } catch (err) {
      res.json({ status: 0, msg: "Send failed", err: String(err) });
    }
  });

  return router;
};
