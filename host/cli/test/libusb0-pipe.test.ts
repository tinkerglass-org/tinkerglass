import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createLibUsb0Device,
  encodeConfigReq,
  encodeDescriptorReq,
  encodeEndpointReq,
  encodeInterfaceReq,
  enumerateLibUsb0,
  LIBUSB_IOCTL,
  LIBUSB_REQUEST_SIZE,
  parseConfigDescriptor,
  parseDeviceDescriptor,
  parseStringDescriptor,
  USB_DESC_CONFIG,
  USB_DESC_DEVICE,
  USB_DESC_STRING,
  type LibUsb0Backend,
  type LibUsb0Handle,
} from "../src/libusb0-pipe.ts";

function makeDeviceDesc(vid: number, pid: number, iProduct = 1, iSerial = 2): Buffer {
  const b = Buffer.alloc(18);
  b[0] = 18;
  b[1] = USB_DESC_DEVICE;
  b.writeUInt16LE(vid, 8);
  b.writeUInt16LE(pid, 10);
  b.writeUInt16LE(0x0100, 12);
  b[15] = iProduct;
  b[16] = iSerial;
  b[17] = 1;
  return b;
}

function makeConfigDesc(): Buffer {
  const cfg = Buffer.from([9, USB_DESC_CONFIG, 32, 0, 1, 1, 0, 0x80, 50]);
  const iface = Buffer.from([9, 4, 4, 0, 2, 0xff, 0x43, 0x01, 0]);
  const epOut = Buffer.from([7, 5, 0x04, 0x02, 0x00, 0x02, 0]);
  const epIn = Buffer.from([7, 5, 0x85, 0x02, 0x00, 0x02, 0]);
  return Buffer.concat([cfg, iface, epOut, epIn]);
}

function makeStringDesc(text: string): Buffer {
  const utf16 = Buffer.from(text, "utf16le");
  return Buffer.concat([Buffer.from([utf16.length + 2, USB_DESC_STRING]), utf16]);
}

test("libusb0 IOCTL constants and 24-byte request encoding match driver_api.h", () => {
  assert.equal(LIBUSB_IOCTL.SET_CONFIGURATION, 0x00222004);
  assert.equal(LIBUSB_IOCTL.GET_DESCRIPTOR, 0x00222024);
  assert.equal(LIBUSB_IOCTL.INTERRUPT_OR_BULK_WRITE, 0x00222029);
  assert.equal(LIBUSB_IOCTL.INTERRUPT_OR_BULK_READ, 0x0022202e);
  assert.equal(LIBUSB_IOCTL.RESET_ENDPOINT, 0x00222038);
  assert.equal(LIBUSB_IOCTL.ABORT_ENDPOINT, 0x0022203c);
  assert.equal(LIBUSB_IOCTL.CLAIM_INTERFACE, 0x00222054);
  assert.equal(LIBUSB_IOCTL.RELEASE_INTERFACE, 0x00222058);

  const desc = encodeDescriptorReq(USB_DESC_DEVICE, 0, 0x0409, 0, 1234);
  assert.equal(desc.length, LIBUSB_REQUEST_SIZE);
  assert.equal(desc.readUInt32LE(0), 1234);
  assert.equal(desc.readUInt32LE(4), USB_DESC_DEVICE);
  assert.equal(desc.readUInt32LE(12), 0x0409);

  const cfg = encodeConfigReq(1);
  assert.equal(cfg.readUInt32LE(4), 1);

  const intf = encodeInterfaceReq(4, 0);
  assert.equal(intf.readUInt32LE(4), 4);
  assert.equal(intf.readUInt32LE(8), 0);

  const ep = encodeEndpointReq(0x85, 512, 3000);
  assert.equal(ep.readUInt32LE(0), 3000);
  assert.equal(ep.readUInt32LE(4), 0x85);
  assert.equal(ep.readUInt32LE(8), 512);
});

test("descriptor parsers decode DJI device, config and string descriptors", () => {
  const dev = parseDeviceDescriptor(makeDeviceDesc(0x2ca3, 0x0020));
  assert.deepEqual(dev, {
    vid: 0x2ca3,
    pid: 0x0020,
    bcdDevice: 0x0100,
    iManufacturer: 0,
    iProduct: 1,
    iSerialNumber: 2,
    bNumConfigurations: 1,
  });
  const cfg = parseConfigDescriptor(makeConfigDesc());
  assert.ok(cfg);
  assert.equal(cfg.configurationValue, 1);
  assert.equal(cfg.interfaces.length, 1);
  assert.equal(cfg.interfaces[0].interfaceNumber, 4);
  assert.equal(cfg.interfaces[0].alternate.interfaceClass, 0xff);
  assert.equal(cfg.interfaces[0].alternate.endpoints[0].endpointNumber, 4);
  assert.equal(cfg.interfaces[0].alternate.endpoints[0].direction, "out");
  assert.equal(cfg.interfaces[0].alternate.endpoints[1].endpointNumber, 5);
  assert.equal(cfg.interfaces[0].alternate.endpoints[1].direction, "in");
  assert.equal(parseStringDescriptor(makeStringDesc("G3-1234")), "G3-1234");
});

test("mock libusb0 backend enumerates and transfers DUML bulk packets", async () => {
  const devDesc = makeDeviceDesc(0x2ca3, 0x0020);
  const cfgDesc = makeConfigDesc();
  const strProd = makeStringDesc("DJI Goggles 3");
  const strSer = makeStringDesc("TESTSER1");
  const calls: { code: number; ep?: number; data?: Uint8Array }[] = [];

  const backend: LibUsb0Backend = {
    probePaths: () => ["\\\\.\\libusb0-0001", "\\\\.\\libusb0-0002"],
    open(path: string): LibUsb0Handle | null {
      if (path.endsWith("0002")) return null;
      return {
        path,
        ioctlSync(code, inBuf, outBuf) {
          calls.push({ code });
          if (code === LIBUSB_IOCTL.GET_DESCRIPTOR && outBuf) {
            const type = Buffer.from(inBuf).readUInt32LE(4);
            const idx = Buffer.from(inBuf).readUInt32LE(8);
            const src = type === USB_DESC_DEVICE ? devDesc
              : type === USB_DESC_CONFIG ? cfgDesc
              : type === USB_DESC_STRING ? (idx === 1 ? strProd : strSer) : null;
            if (!src) return 0;
            const n = Math.min(src.length, outBuf.length);
            Buffer.from(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength).set(src.subarray(0, n));
            return n;
          }
          return 0;
        },
        async ioctlAsync(code, inBuf, outBuf) {
          const ep = Buffer.from(inBuf).readUInt32LE(4);
          if (code === LIBUSB_IOCTL.INTERRUPT_OR_BULK_WRITE && outBuf) {
            calls.push({ code, ep, data: new Uint8Array(outBuf) });
            return outBuf.length;
          }
          if (code === LIBUSB_IOCTL.INTERRUPT_OR_BULK_READ && outBuf) {
            const reply = Buffer.from("<dji/>");
            Buffer.from(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength).set(reply);
            calls.push({ code, ep });
            return reply.length;
          }
          return 0;
        },
        close() {},
      };
    },
  };

  const infos = enumerateLibUsb0(backend, 0x2ca3);
  assert.equal(infos.length, 1);
  assert.equal(infos[0].serialNumber, "TESTSER1");
  assert.equal(infos[0].productName, "DJI Goggles 3");

  const usbDev = createLibUsb0Device(backend, infos[0]);
  await usbDev.open();
  assert.equal(usbDev.opened, true);
  await usbDev.claimInterface(4);
  const sent = await usbDev.transferOut(4, new Uint8Array([0x55, 0x06]));
  assert.equal(sent.bytesWritten, 2);
  const got = await usbDev.transferIn(5, 64);
  assert.equal(Buffer.from(got.data!.buffer, got.data!.byteOffset, got.data!.byteLength).toString(), "<dji/>");
  await usbDev.releaseInterface(4);
  await usbDev.close();
  assert.equal(usbDev.opened, false);
  assert.ok(calls.some((c) => c.code === LIBUSB_IOCTL.CLAIM_INTERFACE));
  assert.ok(calls.some((c) => c.code === LIBUSB_IOCTL.INTERRUPT_OR_BULK_WRITE && c.ep === 0x04));
  assert.ok(calls.some((c) => c.code === LIBUSB_IOCTL.INTERRUPT_OR_BULK_READ && c.ep === 0x85));
  assert.ok(calls.some((c) => c.code === LIBUSB_IOCTL.RELEASE_INTERFACE));
});
