import { homedir, networkInterfaces } from "node:os";
import { dirname, join } from "node:path";

import { AttachmentStore } from "./attachments/store.js";
import { BridgeController } from "./bridge/controller.js";
import {
  UnavailableTranscriber,
  WhisperHttpClient,
} from "./asr/whisper.js";
import { AppServerCatalog } from "./catalog/app-server.js";
import { readDesktopProjects } from "./catalog/desktop-projects.js";
import {
  activateCodexThread,
  AppServerTaskCreator,
  codexThreadUrl,
  openStdioAppServer,
} from "./catalog/task-creator.js";
import { BridgeStore } from "./domain/store.js";
import { RequestAuthenticator } from "./security/request-auth.js";
import { createBridgeApp, type BridgeAppDependencies } from "./http/app.js";
import {
  CodexIpcAdapter,
  CURRENT_DESKTOP_ADAPTER,
} from "./ipc/adapter.js";
import { CodexIpcClient } from "./ipc/client.js";
import {
  FileDeviceRegistry,
  PairingService,
} from "./security/device-registry.js";
import {
  detectDesktopPackageVersion,
  findCodexDesktopAppExecutable,
  findCodexRuntime,
} from "./runtime/desktop.js";
import { SharedDesktop } from "./runtime/shared-desktop.js";

const host = process.env.BRIDGE_HOST ?? "0.0.0.0";
const port = Number(process.env.BRIDGE_PORT ?? 8765);
const buildId = process.env.BRIDGE_BUILD_ID ?? null;
const dataRoot =
  process.env.BRIDGE_DATA_DIR ??
  join(process.env.APPDATA ?? homedir(), "OneSCodexRemote");
const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");

const desktopVersion = await detectDesktopPackageVersion();
const runtime = await findCodexRuntime();
const startedAt = Date.now();
const store = new BridgeStore();
const ipc = new CodexIpcClient({ clientType: "codex-desktop-android-remote" });
const adapter = new CodexIpcAdapter(
  ipc,
  CURRENT_DESKTOP_ADAPTER,
  desktopVersion,
  runtime.version,
);
const catalog = new AppServerCatalog(async () => (await findCodexRuntime()).executable);
const taskCreator = new AppServerTaskCreator(
  () => openStdioAppServer(runtime.executable),
);
const shared = new SharedDesktop(store, async () => {
  const desktop = await findCodexDesktopAppExecutable();
  return desktop ? join(dirname(desktop), "resources", "codex.exe") : runtime.executable;
}, desktopVersion);
const controller = new BridgeController(
  () => shared.writable ? shared : adapter,
  store,
  catalog,
  () => shared.writable ? shared : taskCreator,
  {
    activateThread: (threadId) => activateCodexThread(codexThreadUrl(threadId)),
    readDesktopProjects: () => readDesktopProjects(codexHome),
  },
);
const registry = await FileDeviceRegistry.open(join(dataRoot, "devices.json"));
const pairing = new PairingService(registry, process.env.BRIDGE_PAIRING_CODE);
const attachments = await AttachmentStore.open(
  join(codexHome, "attachments", "codex-remote"),
);
const transcriber = process.env.WHISPER_SERVER_URL
  ? new WhisperHttpClient(process.env.WHISPER_SERVER_URL)
  : new UnavailableTranscriber();

let requestShutdown = () => {};
let lastIpcError: string | null = null;
const desktopStatus = () => shared.writable ? "connected" : ipc.status;
shared.onConnectionChange(() => store.appendEvent("ipc.status", { status: desktopStatus() }));

ipc.onBroadcast((frame) => {
  if (shared.writable) return;
  try {
    controller.ingestIpcFrame(frame);
  } catch (error) {
    store.appendEvent("protocol.error", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
ipc.onStatus((status) => {
  if (shared.writable) return;
  store.appendEvent("ipc.status", { status });
  if (status === "connected") {
    lastIpcError = null;
    void controller.restoreFollowing();
    void adapter.requestFollowingStatus().catch((error) => {
      store.appendEvent("ipc.following_status_error", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
});
ipc.onError((error) => {
  if (error.message === lastIpcError) return;
  lastIpcError = error.message;
  store.appendEvent("ipc.error", { error: error.message });
  console.error(`Codex IPC: ${error.message}`);
});

let webPort: number | null = null;
const dependencies: BridgeAppDependencies = {
  controller,
  store,
  registry,
  pairing,
  ipcStatus: desktopStatus,
  asrStatus: () => transcriber.status(),
  transcriber,
  attachments,
  localStatus: () => ({
    host,
    port,
    webPort,
    pid: process.pid,
    startedAt,
    buildId,
    desktopVersion,
    runtimeVersion: runtime.version,
    desktopTransport: shared.writable ? "app-server" : ipc.status === "connected" ? "ipc" : null,
    desktopSandboxSetup: shared.sandboxSetup,
    addresses: lanAddresses().map((address) => ({
      address,
      kind: isTailscaleAddress(address) ? "tailscale" : "lan",
      url: `http://${address}:${port}`,
    })),
  }),
  requestShutdown: () => requestShutdown(),
  openDesktop: () => shared.openDesktop(),
};
const authenticator = new RequestAuthenticator();
const app = createBridgeApp(dependencies, { authenticator });
const web = createBridgeApp(dependencies, { authenticator, web: true });

try {
  await shared.listen();
} catch {
  console.error("Could not start the loopback App Server listener.");
}
await app.listen({ host, port });
try {
  // Serve connects from loopback. Keep the manager API off this listener entirely.
  await web.listen({ host: "127.0.0.1", port: 18766 });
  webPort = 18766;
} catch {
  console.error("iPhone web listener unavailable on 127.0.0.1:18766.");
}
if (process.env.BRIDGE_DESKTOP_ENDPOINT_FILE) {
  await shared.publishNativeEndpoint(process.env.BRIDGE_DESKTOP_ENDPOINT_FILE).catch(() => {
    console.error("Could not publish the local Codex Desktop endpoint.");
  });
}
console.log(`Codex Desktop Android Remote Bridge listening on ${host}:${port}`);
console.log(`Codex Desktop ${desktopVersion ?? "connected"}`);
console.log(`Pairing code (10 minutes): ${pairing.currentCode}`);
for (const address of lanAddresses()) console.log(`LAN URL: http://${address}:${port}`);

const shutdown = async () => {
  ipc.dispose();
  catalog.dispose();
  await shared.close();
  await web.close();
  await app.close();
  process.exit(0);
};
requestShutdown = () => void shutdown();
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

void ipc.connect().catch(() => undefined);
void catalog.start().catch(() => undefined);

function lanAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter(
      (entry): entry is NonNullable<typeof entry> =>
        entry != null && entry.family === "IPv4" && !entry.internal,
    )
    .map((entry) => entry.address);
}

function isTailscaleAddress(address: string): boolean {
  const match = address.match(/^100\.(\d{1,3})\./);
  if (!match) return false;
  const secondOctet = Number(match[1]);
  return secondOctet >= 64 && secondOctet <= 127;
}
