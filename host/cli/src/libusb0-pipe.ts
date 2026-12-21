// Windows per-device transport for libusb-win32 (libusb0.sys) — the driver DJI Assistant 2
// binds to interfaces 3–7 (including DUML interface 4). Talks straight to the kernel driver
// via kernel32 DeviceIoControl through koffi, so no Zadig step and no libusb0.dll/libusbK.dll
// are needed.
import { device } from "../../core/src/contract.ts";

const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const FILE_SHARE_READ = 0x01;
const FILE_SHARE_WRITE = 0x02;
const OPEN_EXISTING = 3;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const FILE_FLAG_OVERLAPPED = 0x40000000;

const FILE_DEVICE_UNKNOWN = 0x22;
const METHOD_BUFFERED = 0;
const METHOD_IN_DIRECT = 1;
const METHOD_OUT_DIRECT = 2;
const FILE_ANY_ACCESS = 0;

const ctlCode = (fn: number, method: number): number =>
  (((FILE_DEVICE_UNKNOWN << 16) | (FILE_ANY_ACCESS << 14) | (fn << 2) | method) >>> 0);

/** Verified libusb-win32 driver_api.h IOCTL codes. */
export const LIBUSB_IOCTL = {
  SET_CONFIGURATION: ctlCode(0x801, METHOD_BUFFERED),
  GET_DESCRIPTOR: ctlCode(0x809, METHOD_BUFFERED),
  INTERRUPT_OR_BULK_WRITE: ctlCode(0x80a, METHOD_IN_DIRECT),
  INTERRUPT_OR_BULK_READ: ctlCode(0x80b, METHOD_OUT_DIRECT),
  RESET_ENDPOINT: ctlCode(0x80e, METHOD_BUFFERED),
  ABORT_ENDPOINT: ctlCode(0x80f, METHOD_BUFFERED),
  CLAIM_INTERFACE: ctlCode(0x815, METHOD_BUFFERED),
  RELEASE_INTERFACE: ctlCode(0x816, METHOD_BUFFERED),
} as const;

export const LIBUSB_REQUEST_SIZE = 24;
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_DEVICES = 256;

export const USB_DESC_DEVICE = 1;
export const USB_DESC_CONFIG = 2;
export const USB_DESC_STRING = 3;

const newReq = (timeoutMs: number): Buffer => {
  const b = Buffer.alloc(LIBUSB_REQUEST_SIZE);
  b.writeUInt32LE(timeoutMs >>> 0, 0);
  return b;
};

export function encodeDescriptorReq(type: number, index = 0, languageId = 0, recipient = 0, timeoutMs = DEFAULT_TIMEOUT_MS): Buffer {
  const b = newReq(timeoutMs);
  b.writeUInt32LE(type >>> 0, 4);
  b.writeUInt32LE(index >>> 0, 8);
  b.writeUInt32LE(languageId >>> 0, 12);
  b.writeUInt32LE(recipient >>> 0, 16);
  return b;
}

export function encodeConfigReq(configuration: number, timeoutMs = DEFAULT_TIMEOUT_MS): Buffer {
  const b = newReq(timeoutMs);
  b.writeUInt32LE(configuration >>> 0, 4);
  return b;
}

export function encodeInterfaceReq(iface: number, altSetting = 0, timeoutMs = DEFAULT_TIMEOUT_MS): Buffer {
  const b = newReq(timeoutMs);
  b.writeUInt32LE(iface >>> 0, 4);
  b.writeUInt32LE(altSetting >>> 0, 8);
  return b;
}

export function encodeEndpointReq(endpoint: number, packetSize = 0, timeoutMs = DEFAULT_TIMEOUT_MS): Buffer {
  const b = newReq(timeoutMs);
  b.writeUInt32LE(endpoint & 0xff, 4);
  b.writeUInt32LE(packetSize >>> 0, 8);
  return b;
}

export interface ParsedDeviceDescriptor {
  vid: number;
  pid: number;
  bcdDevice: number;
  iManufacturer: number;
  iProduct: number;
  iSerialNumber: number;
  bNumConfigurations: number;
}

export function parseDeviceDescriptor(buf: Uint8Array): ParsedDeviceDescriptor | null {
  if (buf.length < 18 || buf[0] < 18 || buf[1] !== USB_DESC_DEVICE) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    vid: dv.getUint16(8, true),
    pid: dv.getUint16(10, true),
    bcdDevice: dv.getUint16(12, true),
    iManufacturer: buf[14],
    iProduct: buf[15],
    iSerialNumber: buf[16],
    bNumConfigurations: buf[17],
  };
}

export function parseStringDescriptor(buf: Uint8Array): string {
  if (buf.length < 2 || buf[1] !== USB_DESC_STRING) return "";
  const len = Math.min(buf[0], buf.length);
  if (len <= 2) return "";
  return Buffer.from(buf.buffer, buf.byteOffset + 2, len - 2).toString("utf16le");
}

function endpointTypeName(bmAttributes: number): USBEndpointType {
  const t = bmAttributes & 0x03;
  if (t === 1) return "isochronous";
  if (t === 2) return "bulk";
  if (t === 3) return "interrupt";
  return "bulk";
}

export function parseConfigDescriptor(buf: Uint8Array): USBConfiguration | null {
  if (buf.length < 9 || buf[1] !== USB_DESC_CONFIG) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const totalLen = Math.min(dv.getUint16(2, true), buf.length);
  const configurationValue = buf[5];
  const interfacesMap = new Map<number, { interfaceNumber: number; alternates: USBAlternateInterface[] }>();
  let curAlt: {
    alternateSetting: number;
    interfaceClass: number;
    interfaceSubclass: number;
    interfaceProtocol: number;
    interfaceName: string | null;
    endpoints: USBEndpoint[];
  } | null = null;

  let off = 0;
  while (off + 2 <= totalLen) {
    const bLen = buf[off];
    const bType = buf[off + 1];
    if (bLen < 2 || off + bLen > totalLen) break;
    if (bType === 4 && bLen >= 9) {
      const num = buf[off + 2];
      const alt = buf[off + 3];
      curAlt = {
        alternateSetting: alt,
        interfaceClass: buf[off + 5],
        interfaceSubclass: buf[off + 6],
        interfaceProtocol: buf[off + 7],
        interfaceName: null,
        endpoints: [],
      };
      let iface = interfacesMap.get(num);
      if (!iface) {
        iface = { interfaceNumber: num, alternates: [] };
        interfacesMap.set(num, iface);
      }
      iface.alternates.push(curAlt as unknown as USBAlternateInterface);
    } else if (bType === 5 && bLen >= 7 && curAlt) {
      const addr = buf[off + 2];
      const attr = buf[off + 3];
      const mps = dv.getUint16(off + 4, true);
      curAlt.endpoints.push({
        endpointNumber: addr & 0x0f,
        direction: (addr & 0x80) !== 0 ? "in" : "out",
        type: endpointTypeName(attr),
        packetSize: mps,
      });
    }
    off += bLen;
  }

  const interfaces = [...interfacesMap.values()]
    .sort((a, b) => a.interfaceNumber - b.interfaceNumber)
    .map((iface) => ({
      interfaceNumber: iface.interfaceNumber,
      alternate: iface.alternates[0],
      alternates: iface.alternates,
      claimed: false,
    }));

  return {
    configurationValue,
    configurationName: null,
    interfaces,
  } as USBConfiguration;
}

/** Injectable low-level handle for libusb0.sys (real koffi/kernel32 on Windows, mocked in tests). */
export interface LibUsb0Handle {
  readonly path: string;
  ioctlSync(code: number, inBuf: Uint8Array, outBuf: Uint8Array | null): number;
  ioctlAsync(code: number, inBuf: Uint8Array, outBuf: Uint8Array | null): Promise<number>;
  close(): void;
}

export interface LibUsb0Backend {
  probePaths(): string[];
  open(path: string): LibUsb0Handle | null;
}

export interface LibUsb0DeviceInfo {
  id: string;
  path: string;
  vid: number;
  pid: number;
  serialNumber: string;
  productName: string;
  driver: "libusb0";
  configurations: USBConfiguration[];
}

function readDescriptorSync(h: LibUsb0Handle, type: number, index: number, length: number, langId = 0): Uint8Array | null {
  const out = Buffer.alloc(length);
  try {
    const n = h.ioctlSync(LIBUSB_IOCTL.GET_DESCRIPTOR, encodeDescriptorReq(type, index, langId), out);
    return n > 0 ? out.subarray(0, n) : null;
  } catch {
    return null;
  }
}

function readConfigSync(h: LibUsb0Handle, index: number): USBConfiguration | null {
  const head = readDescriptorSync(h, USB_DESC_CONFIG, index, 9);
  if (!head || head.length < 9 || head[1] !== USB_DESC_CONFIG) return null;
  const totalLen = new DataView(head.buffer, head.byteOffset, head.byteLength).getUint16(2, true);
  if (totalLen < 9 || totalLen > 4096) return null;
  const full = readDescriptorSync(h, USB_DESC_CONFIG, index, totalLen);
  return full ? parseConfigDescriptor(full) : null;
}

function readStringSync(h: LibUsb0Handle, index: number): string {
  if (!index) return "";
  const raw = readDescriptorSync(h, USB_DESC_STRING, index, 255, 0x0409);
  return raw ? parseStringDescriptor(raw) : "";
}

function toBytes(src: BufferSource): Uint8Array {
  if (src instanceof ArrayBuffer) return new Uint8Array(src);
  return new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
}

/** Wrap a libusb0.sys device path as a WebUSB-compatible USBDevice (for enableAdb / DUML). */
export function createLibUsb0Device(backend: LibUsb0Backend, info: LibUsb0DeviceInfo): USBDevice {
  let handle: LibUsb0Handle | null = null;
  let activeConfig: USBConfiguration | null = info.configurations[0] ?? null;
  const claimed = new Set<number>();

  const requireHandle = () => {
    if (!handle) throw new Error("libusb0 device is not open");
    return handle;
  };

  const setClaimed = (ifaceNum: number, state: boolean) => {
    for (const c of info.configurations) {
      const i = c.interfaces.find((x) => x.interfaceNumber === ifaceNum);
      if (i) (i as { claimed: boolean }).claimed = state;
    }
  };

  const dev = {
    get vendorId() { return info.vid; },
    get productId() { return info.pid; },
    get serialNumber() { return info.serialNumber; },
    get productName() { return info.productName; },
    get manufacturerName() { return "DJI"; },
    get opened() { return handle !== null; },
    get configuration() { return activeConfig; },
    get configurations() { return info.configurations; },

    async open() {
      if (handle) return;
      const h = backend.open(info.path);
      if (!h) throw new Error(`could not open DJI libusb0 device ${info.path}`);
      handle = h;
    },

    async close() {
      if (!handle) return;
      const h = handle;
      handle = null;
      for (const iface of claimed) {
        try { h.ioctlSync(LIBUSB_IOCTL.RELEASE_INTERFACE, encodeInterfaceReq(iface), null); } catch { /* ignore */ }
        setClaimed(iface, false);
      }
      claimed.clear();
      try { h.close(); } catch { /* ignore */ }
    },

    async selectConfiguration(configurationValue: number) {
      const h = requireHandle();
      const found = info.configurations.find((c) => c.configurationValue === configurationValue);
      if (!found) throw new Error(`configuration ${configurationValue} not found`);
      if (activeConfig?.configurationValue !== configurationValue) {
        h.ioctlSync(LIBUSB_IOCTL.SET_CONFIGURATION, encodeConfigReq(configurationValue), null);
        activeConfig = found;
      }
    },

    async claimInterface(interfaceNumber: number) {
      const h = requireHandle();
      if (claimed.has(interfaceNumber)) return;
      h.ioctlSync(LIBUSB_IOCTL.CLAIM_INTERFACE, encodeInterfaceReq(interfaceNumber), null);
      claimed.add(interfaceNumber);
      setClaimed(interfaceNumber, true);
    },

    async releaseInterface(interfaceNumber: number) {
      const h = requireHandle();
      if (!claimed.has(interfaceNumber)) return;
      try { h.ioctlSync(LIBUSB_IOCTL.RELEASE_INTERFACE, encodeInterfaceReq(interfaceNumber), null); }
      finally {
        claimed.delete(interfaceNumber);
        setClaimed(interfaceNumber, false);
      }
    },

    async transferOut(endpointNumber: number, data: BufferSource): Promise<USBOutTransferResult> {
      const h = requireHandle();
      const payload = toBytes(data);
      const ep = endpointNumber & 0x7f;
      // In Windows METHOD_IN_DIRECT, lpOutBuffer carries the data written to the device.
      const bytesWritten = await h.ioctlAsync(LIBUSB_IOCTL.INTERRUPT_OR_BULK_WRITE, encodeEndpointReq(ep), payload);
      return { bytesWritten, status: "ok" };
    },

    async transferIn(endpointNumber: number, length: number): Promise<USBInTransferResult> {
      const h = requireHandle();
      const ep = (endpointNumber & 0x7f) | 0x80;
      const out = Buffer.allocUnsafe(length);
      const got = await h.ioctlAsync(LIBUSB_IOCTL.INTERRUPT_OR_BULK_READ, encodeEndpointReq(ep), out);
      const slice = out.subarray(0, got);
      const copy = new Uint8Array(slice.byteLength);
      copy.set(slice);
      return { data: new DataView(copy.buffer), status: "ok" };
    },

    async clearHalt(direction: USBDirection, endpointNumber: number) {
      const h = requireHandle();
      const ep = (endpointNumber & 0x7f) | (direction === "in" ? 0x80 : 0);
      h.ioctlSync(LIBUSB_IOCTL.RESET_ENDPOINT, encodeEndpointReq(ep), null);
    },
  };

  return dev as unknown as USBDevice;
}

/** Enumerate all devices currently bound to libusb0.sys matching `vid`. */
export function enumerateLibUsb0(backend: LibUsb0Backend, vid = device.usb.vid): LibUsb0DeviceInfo[] {
  const found: LibUsb0DeviceInfo[] = [];
  for (const path of backend.probePaths()) {
    const h = backend.open(path);
    if (!h) continue;
    try {
      const devRaw = readDescriptorSync(h, USB_DESC_DEVICE, 0, 18);
      const desc = devRaw ? parseDeviceDescriptor(devRaw) : null;
      if (!desc || desc.vid !== vid) continue;
      const configs: USBConfiguration[] = [];
      for (let i = 0; i < Math.min(desc.bNumConfigurations, 4); i++) {
        const cfg = readConfigSync(h, i);
        if (cfg) configs.push(cfg);
      }
      if (!configs.length) continue;
      found.push({
        id: path,
        path,
        vid: desc.vid,
        pid: desc.pid,
        serialNumber: readStringSync(h, desc.iSerialNumber),
        productName: readStringSync(h, desc.iProduct),
        driver: "libusb0",
        configurations: configs,
      });
    } finally {
      h.close();
    }
  }
  return found;
}

let cachedBackend: Promise<LibUsb0Backend | null> | null = null;

async function loadKoffiLibUsb0Backend(): Promise<LibUsb0Backend | null> {
  if (process.platform !== "win32") return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let koffi: any;
  try { koffi = (await import("koffi")).default; } catch { return null; }

  const kernel32 = koffi.load("kernel32.dll");
  const CreateFileW = kernel32.func("void * __stdcall CreateFileW(const char16 *name, uint32 access, uint32 share, void *sec, uint32 disp, uint32 flags, void *tmpl)");
  const DeviceIoControl = kernel32.func("int __stdcall DeviceIoControl(void *handle, uint32 code, const void *inBuf, uint32 inLen, void *outBuf, uint32 outLen, _Out_ uint32 *returned, void *overlapped)");
  const CloseHandle = kernel32.func("int __stdcall CloseHandle(void *handle)");

  const isInvalid = (h: unknown): boolean => {
    if (!h) return true;
    const addr = koffi.address(h) as bigint;
    return addr === 0n || addr === 0xffffffffn || addr === 0xffffffffffffffffn;
  };

  return {
    probePaths(): string[] {
      const paths: string[] = [];
      for (let i = 1; i < MAX_DEVICES; i++) paths.push(`\\\\.\\libusb0-${String(i).padStart(4, "0")}`);
      return paths;
    },
    open(path: string): LibUsb0Handle | null {
      const fh = CreateFileW(
        path,
        GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        null,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OVERLAPPED,
        null,
      );
      if (isInvalid(fh)) return null;
      return {
        path,
        ioctlSync(code, inBuf, outBuf) {
          const ret = [0];
          const ok = DeviceIoControl(
            fh, code, inBuf, inBuf.byteLength,
            outBuf, outBuf ? outBuf.byteLength : 0, ret, null,
          );
          if (!ok) throw new Error(`libusb0 IOCTL 0x${code.toString(16)} failed (Win32 error ${koffi.errno()})`);
          return ret[0];
        },
        ioctlAsync(code, inBuf, outBuf) {
          return new Promise<number>((resolve, reject) => {
            const ret = [0];
            DeviceIoControl.async(
              fh, code, inBuf, inBuf.byteLength,
              outBuf, outBuf ? outBuf.byteLength : 0, ret, null,
              (err: unknown, ok: number) => {
                if (err) reject(err);
                else if (!ok) reject(new Error(`libusb0 async IOCTL 0x${code.toString(16)} failed (Win32 error ${koffi.errno()})`));
                else resolve(ret[0]);
              },
            );
          });
        },
        close() { CloseHandle(fh); },
      };
    },
  };
}

/** Return WebUSB-compatible handles for DJI devices bound to libusb0.sys (Windows only). */
export async function getLibUsb0Devices(vid = device.usb.vid): Promise<USBDevice[]> {
  cachedBackend ??= loadKoffiLibUsb0Backend();
  const backend = await cachedBackend;
  if (!backend) return [];
  return enumerateLibUsb0(backend, vid).map((info) => createLibUsb0Device(backend, info));
}

/** Minimal WebUSB wrapper over libusb0.sys devices for enableAdb(). */
export function makeLibUsb0WebUsb(vid = device.usb.vid): USB {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  return {
    getDevices: () => getLibUsb0Devices(vid),
    async requestDevice() {
      const ds = await getLibUsb0Devices(vid);
      if (!ds.length) throw new Error("no DJI libusb0 device found");
      return ds[0];
    },
    addEventListener(type: string, cb: EventListenerOrEventListenerObject | null) {
      if (!cb) return;
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(cb);
    },
    removeEventListener(type: string, cb: EventListenerOrEventListenerObject | null) {
      if (!cb) return;
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent: () => true,
    onconnect: null,
    ondisconnect: null,
  } as unknown as USB;
}
