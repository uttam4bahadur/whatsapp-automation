// routes/bulkRoutes.js
const express = require("express");
const router = express.Router();

module.exports = function (app) {

  const {
    dbQuery,
    getApiKeyRow,
    checkMessageLimit,
    processBulkJob,
    clients
  } = app;

  router.post('/bulk-send', async (req, res) => {
    const { api_key, device_id, message, numbers, wait } = req.body || {};

    if (!api_key || !device_id || !message || !Array.isArray(numbers))
      return res.json({ status: 0, msg: "Missing fields" });

    try {
      const api = await getApiKeyRow(api_key);
      if (!api) return res.json({ status: 0, msg: "Invalid API Key" });

      const limit = await checkMessageLimit(api.tenant_id, numbers.length);
      if (!limit.allowed)
        return res.json({
          status: 0,
          msg: "MESSAGE_LIMIT_EXCEEDED",
          remaining: limit.remaining
        });

      const devRows = await dbQuery("SELECT * FROM devices WHERE id=?", [device_id]);
      if (!devRows.length) return res.json({ status: 0, msg: "Device not found" });

      const dev = devRows[0];

      if (dev.status !== "connected")
        return res.json({ status: 0, msg: "Device not connected" });

      const jobInsert = await dbQuery(
        "INSERT INTO bulk_jobs (tenant_id, device_id, client_id, api_key, message, numbers_json, created_at) VALUES (?, ?, ?, ?, ?, ?, NOW())",
        [api.tenant_id, device_id, dev.client_id, api_key, message, JSON.stringify(numbers)]
      );

      const jobId = jobInsert.insertId;

      processBulkJob({
        id: jobId,
        client_id: dev.client_id,
        tenant_id: api.tenant_id,
        numbers_json: JSON.stringify(numbers),
        message
      });

      res.json({ status: 1, msg: "job_created", job_id: jobId });

    } catch (err) {
      res.json({ status: 0, msg: String(err) });
    }
  });

  return router;
};
