import type { INestApplication } from '@nestjs/common';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sniffLogoType } from '../src/platform/tenant.controller';
import { Client, createTestApp } from './helpers';

// Smallest valid 1×1 PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x1a, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);

let app: INestApplication;
beforeAll(async () => {
  app = await createTestApp();
});
afterAll(async () => {
  await app.close();
});

const binary = (c: Client, path: string) =>
  c
    .get(path)
    .buffer(true)
    .parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (d: Buffer) => chunks.push(d));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });

describe('business logo', () => {
  it('reads the image type from the file’s own bytes', () => {
    expect(sniffLogoType(PNG)).toBe('image/png');
    expect(sniffLogoType(JPEG)).toBe('image/jpeg');
    expect(sniffLogoType(WEBP)).toBe('image/webp');
    expect(sniffLogoType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffLogoType(Buffer.from('GIF89a'))).toBeNull();
  });

  it('uploads, serves to members only, replaces and removes the logo', async () => {
    const owner = await Client.signIn(app);
    await owner.createBusiness('Logo Shop');
    expect((await owner.get('/tenant').expect(200)).body.logoUpdatedAt).toBeNull();
    await owner.get('/tenant/logo').expect(404);

    const saved = (await owner.put('/tenant/logo', { data: `data:image/png;base64,${PNG.toString('base64')}` }).expect(200)).body;
    expect(saved).toMatchObject({ contentType: 'image/png', bytes: PNG.length });
    expect((await owner.get('/tenant').expect(200)).body.logoUpdatedAt).toBeTruthy();

    const res = await binary(owner, '/tenant/logo').expect(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toContain('private');
    expect(Buffer.compare(res.body as Buffer, PNG)).toBe(0);

    // Any member can see it; only tenant.manage can change it.
    const staff = await owner.invite(await Client.signIn(app), 'staff');
    await binary(staff, '/tenant/logo').expect(200);
    await staff.put('/tenant/logo', { data: PNG.toString('base64') }).expect(403);
    await staff.delete('/tenant/logo').expect(403);

    // Another business can't read it: it sees its own (none).
    const other = await Client.signIn(app);
    await other.createBusiness('Other Shop');
    await other.get('/tenant/logo').expect(404);
    // Nor by naming this business without being a member.
    other.tenantId = owner.tenantId;
    await other.get('/tenant/logo').expect(403);

    const jpeg = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#123456' } }).jpeg().toBuffer();
    await owner.put('/tenant/logo', { data: jpeg.toString('base64') }).expect(200);
    expect((await binary(owner, '/tenant/logo').expect(200)).headers['content-type']).toBe('image/jpeg');

    await owner.delete('/tenant/logo').expect(204);
    await owner.get('/tenant/logo').expect(404);
    const audit = (await owner.get('/audit').expect(200)).body.entries.map((e: { action: string }) => e.action);
    expect(audit).toEqual(expect.arrayContaining(['tenant.logo_updated', 'tenant.logo_removed']));
  });

  it('refuses files that aren’t PNG, JPEG or WebP, and files over 1 MB', async () => {
    const owner = await Client.signIn(app);
    await owner.createBusiness();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect((await owner.put('/tenant/logo', { data: svg.toString('base64') }).expect(400)).body.message).toMatch(/PNG, JPEG or WebP/);
    await owner.put('/tenant/logo', { data: 'not base64!!' }).expect(400);
    // Starts like a PNG but isn't one inside.
    const broken = Buffer.concat([PNG.subarray(0, 16), Buffer.alloc(200, 7)]);
    expect((await owner.put('/tenant/logo', { data: broken.toString('base64') }).expect(400)).body.message).toMatch(/couldn’t be read/);
    const big = Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]);
    await owner.put('/tenant/logo', { data: big.toString('base64') }).expect(400);
    await owner.get('/tenant/logo').expect(404);
  });
});
