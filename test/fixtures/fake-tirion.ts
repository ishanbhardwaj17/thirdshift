const mode = process.env.FAKE_TIRION_MODE ?? "ok";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

const prompt = await readStdin();

if (mode === "ok") {
  const secretEcho = process.env.SONAR_TOKEN ?? "";
  process.stdout.write(
    `${JSON.stringify({
      session_id: "sess_abc123",
      answer: `Fixed issue (${prompt.length} chars) token=${secretEcho}`,
      usage: { cost_usd: 0.042 },
    })}\n`,
  );
  process.exit(0);
}

if (mode === "fail") {
  process.stderr.write(`Fatal error using ${process.env.GROQ_API_KEY ?? "none"}\n`);
  process.exit(1);
}

if (mode === "permission_denied") {
  process.stderr.write("Permission denied under --prompt-permission-mode fail-on-ask\n");
  process.exit(1);
}

if (mode === "hang") {
  setInterval(() => {
    process.stdout.write("working...\n");
  }, 100);
}

if (mode === "flood") {
  process.stdout.write("A".repeat(4096));
  process.stderr.write("B".repeat(4096));
  process.exit(0);
}
