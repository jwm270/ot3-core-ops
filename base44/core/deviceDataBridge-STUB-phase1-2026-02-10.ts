Deno.serve(async (req) => {
  try {
    let payloadLength = 0;

    if (req.method === "POST" || req.method === "PUT") {
      const body = await req.text();
      payloadLength = body.length;
      console.log(`[deviceDataBridge] received | payload length: ${payloadLength}`);
    } else {
      console.log(`[deviceDataBridge] received | method: ${req.method} | no body`);
    }

    // Phase 1 stub: ACK fast, no entity writes
    return Response.json({ ok: true });
  } catch (error) {
    console.error(`[deviceDataBridge] error: ${error.message}`);
    return Response.json({ ok: false, error: error.message }, { status: 500 });
  }
});