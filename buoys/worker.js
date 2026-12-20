const EXAMPLE_CSI_PAYLOAD = `
message: Received body: ----CSIBoundary--
Content-Disposition: form-data; name="NULL";filename=Diagnostics3.dat
Content-Type: application/octet-stream

{"head": {"transaction": 0,"signature": 30374,"environment":  {"station_name":  "bench_test","table_name":  "Diagnostics","model":  "CR300","serial_no":  "36592","os_version":  "CR300-CELL210.11.3.0","prog_name":  "CPU:wynken.3b650ccf572b3cea8b6c3e238ea7078c.dld"},"fields":  [{"name":  "BatteryVoltage","type":  "xsd:float","units":  "Volts","process":  "Smp","settable":  false},{"name":  "RSSI","type":  "xsd:float","process":  "Smp","settable":  false}]},"data": [{"time":  "2026-08-13T16:31:00","vals": [13.48,"NAN"]}]}
----CSIBoundary----
`

const influxUrl =
      "https://us-east-1-1.aws.cloud2.influxdata.com/api/v2/write?orgId=500b0cdd30526848&bucket=test&precision=ms";

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

function escapeKey(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/([ ,=])/g, "\\$1");
}

function formatInfluxLine(measurement, environment, record, fields) {
  const timestamp = /(?:Z|[+-]\d\d:\d\d)$/i.test(record.time)
    ? record.time
    : `${record.time}Z`;
  const time = new Date(timestamp).getTime();
  if (!Number.isFinite(time)) throw new Error("Invalid record timestamp");
  const tags = {
    ...environment,
    "station_name": environment.station_name.toLowerCase(),
  };
  const parts = record.vals.map((val, index) => {
    if (val === "NAN") return "";
    if (typeof val !== "number" || !Number.isFinite(val) || !fields[index]) {
      throw new Error("Invalid field value");
    }
    return `${escapeKey(fields[index])}=${val}`;
  }).filter(part => part !== "");
  if (!parts.length) {
    if (record.vals.length && record.vals.every((val, index) => val === "NAN" && fields[index])) {
      return null;
    }
    throw new Error("No values in record");
  }
  const tagString = Object.entries(tags)
    .filter(([, value]) => value !== null && value !== undefined && value !== "")
    .map(([key, value]) => `${escapeKey(key)}=${escapeKey(value)}`)
    .join(",");
  return `${escapeKey(measurement)},${tagString} ${parts.join(",")} ${time}`;
}

function parseCRMessage(body) {
    const startMarker = "application/octet-stream";
    const endMarker = "----CSIBoundary----";
    const startIndex = body.indexOf(startMarker);
    const endIndex = body.indexOf(endMarker, startIndex);

    if (startIndex === -1 || endIndex === -1) {
      const message = "Invalid format: CSI payload not found.";
      throw new Error(message);
    }

    const jsonString = body.substring(startIndex + startMarker.length, endIndex).trim();
    const csiData = JSON.parse(jsonString);
    const environment = csiData.head.environment;
    const measurement = environment.table_name;
    const fields = csiData.head.fields.map(field => field.name);
    if (!csiData.data.length) throw new Error("No records in payload");
    const records = csiData.data.map(record => formatInfluxLine(measurement, environment, record, fields));
    const lines = records.filter(record => record !== null);
    return { lines: lines.join("\n"), omitted: records.length - lines.length };
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return new Response("POST only", { status: 405 });
    }
    const ttnAuthHeader = request.headers.get("X-TTN-Secret");
    if (!ttnAuthHeader || !timingSafeEqual(ttnAuthHeader, env.WEBHOOK_SECRET)) {
      return new Response("Unauthorized", { status: 401 });
    }
    try {
      const body = await request.text();
      const { lines, omitted } = parseCRMessage(body);
      if (lines) {
        const result = await fetch(influxUrl, {
          method: "POST",
          headers: {
            "Authorization": `Token ${env.INFLUX_WRITE}`,
            "Content-Type": "text/plain"
          },
          body: lines
        });
        if (!result.ok) {
          return new Response("Failed to write to InfluxDB", { status: 500 });
        }
      }
      if (omitted) {
        console.warn(`Omitted ${omitted} record(s) containing only NAN values.`);
      }
      return new Response(omitted ? `Ok; omitted ${omitted} NAN-only record(s)` : "Ok", { status: 200 });
    } catch (err) {
      console.error("Error processing request:", err);
      return new Response("Bad Request", { status: 400 });
    }
  }
};
