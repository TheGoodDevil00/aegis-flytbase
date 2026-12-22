import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddDroneRequest, Command, CustomTelemetryRequest, SimControl } from '@cockpit/protocol';
import type { World } from './world.js';

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const MAX_BODY_BYTES = 256 * 1024;

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let raw = '';
    let bytes = 0;
    req.on('data', (c: Buffer | string) => {
      bytes += typeof c === 'string' ? Buffer.byteLength(c) : c.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      raw += c;
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

export function createControlServer(world: World): Server {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const route = `${req.method} ${url.pathname}`;
    try {
      switch (route) {
        case 'GET /health':
          return send(res, 200, { status: 'ok' });
        case 'GET /devices':
          return send(res, 200, world.devices());
        case 'GET /state':
          return send(res, 200, world.snapshot());
        case 'POST /control': {
          const body = (await readJson(req)) as Partial<SimControl>;
          if (body.action === 'start') world.start();
          else if (body.action === 'stop') world.stop();
          else if (body.action === 'reset') world.reset();
          else return send(res, 400, { error: 'action must be start, stop or reset' });
          if (body.speed !== undefined) world.setSpeed(Number(body.speed));
          return send(res, 200, world.snapshot());
        }
        case 'POST /command': {
          const body = (await readJson(req)) as Partial<Command>;
          if (typeof body.deviceId !== 'string' || (body.type !== 'takeoff' && body.type !== 'land')) {
            return send(res, 400, { error: 'deviceId and type (takeoff|land) are required' });
          }
          return send(res, 200, world.command({ deviceId: body.deviceId, type: body.type }));
        }
        case 'POST /drones': {
          const body = (await readJson(req)) as AddDroneRequest;
          return send(res, 200, world.addDrone(body));
        }
        case 'POST /custom-telemetry': {
          const body = (await readJson(req)) as Partial<CustomTelemetryRequest>;
          if (
            typeof body.deviceId !== 'string' ||
            typeof body.attribute !== 'string' ||
            !body.attribute.trim() ||
            body.attribute.includes('/') ||
            !body.fields ||
            typeof body.fields !== 'object' ||
            Array.isArray(body.fields)
          ) {
            return send(res, 400, { error: 'deviceId, valid attribute, and plain object fields are required' });
          }
          const result = world.setCustomTelemetry({
            deviceId: body.deviceId,
            attribute: body.attribute.trim(),
            fields: body.fields as Record<string, unknown>,
          });
          return send(res, result.ok ? 200 : 404, result);
        }
        case 'DELETE /custom-telemetry': {
          const deviceId = url.searchParams.get('deviceId') ?? undefined;
          const attribute = url.searchParams.get('attribute') ?? undefined;
          const result = world.clearCustomTelemetry(deviceId || undefined, attribute || undefined);
          return send(res, result.ok ? 200 : 404, result);
        }
        default: {
          const m = /^DELETE \/drones\/([^/]+)$/.exec(route);
          if (m) {
            const ok = world.removeDrone(decodeURIComponent(m[1]));
            return send(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'unknown device' });
          }
          return send(res, 404, { error: 'not found' });
        }
      }
    } catch (e) {
      return send(res, 400, { error: (e as Error).message });
    }
  });
}
