import { describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { JwtService } from '@nestjs/jwt';
import { AuthService } from './auth.service.js';
import type { PrismaService } from '../../database/prisma.service.js';
import type { GoogleAuthService, GoogleProfile } from './google-auth.service.js';

function makeConfig(clientId?: string): ConfigService {
  return {
    get: (key: string) => {
      if (key === 'google.clientId') return clientId;
      if (key === 'jwt.accessExpiresIn') return '15m';
      if (key === 'jwt.refreshExpiresIn') return '7d';
      return 'secret';
    },
  } as unknown as ConfigService;
}

function makeJwt(): JwtService {
  return {
    signAsync: vi.fn().mockResolvedValue('signed-token'),
    verifyAsync: vi.fn(),
  } as unknown as JwtService;
}

const profile: GoogleProfile = {
  googleId: 'google-123',
  email: 'user@gmail.com',
  emailVerified: true,
  fullName: 'Google User',
  avatarUrl: 'https://avatar/x.png',
};

describe('AuthService.loginWithGoogle', () => {
  it('creates a new user when none exists', async () => {
    const prisma = {
      user: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: 'u1', email: profile.email }),
      },
    } as unknown as PrismaService;
    const google = {
      isConfigured: () => true,
      verifyIdToken: vi.fn().mockResolvedValue(profile),
    } as unknown as GoogleAuthService;

    const service = new AuthService(prisma, makeJwt(), makeConfig('cid'), google);
    const result = await service.loginWithGoogle('token');

    expect(prisma.user.create).toHaveBeenCalledOnce();
    expect(result.isNewUser).toBe(true);
    expect(result.accessToken).toBe('signed-token');
  });

  it('links Google to an existing password account with the same email', async () => {
    const prisma = {
      user: {
        findUnique: vi
          .fn()
          // by googleId -> none
          .mockResolvedValueOnce(null)
          // by email -> existing
          .mockResolvedValueOnce({ id: 'u2', email: profile.email, avatarUrl: null }),
        update: vi.fn().mockResolvedValue({ id: 'u2', email: profile.email }),
        create: vi.fn(),
      },
    } as unknown as PrismaService;
    const google = {
      isConfigured: () => true,
      verifyIdToken: vi.fn().mockResolvedValue(profile),
    } as unknown as GoogleAuthService;

    const service = new AuthService(prisma, makeJwt(), makeConfig('cid'), google);
    const result = await service.loginWithGoogle('token');

    expect(prisma.user.update).toHaveBeenCalledOnce();
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(result.isNewUser).toBe(false);
  });

  it('returns existing user when googleId already linked', async () => {
    const prisma = {
      user: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce({ id: 'u3', email: profile.email }),
        update: vi.fn(),
        create: vi.fn(),
      },
    } as unknown as PrismaService;
    const google = {
      isConfigured: () => true,
      verifyIdToken: vi.fn().mockResolvedValue(profile),
    } as unknown as GoogleAuthService;

    const service = new AuthService(prisma, makeJwt(), makeConfig('cid'), google);
    const result = await service.loginWithGoogle('token');

    expect(result.isNewUser).toBe(false);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('rejects unverified Google emails', async () => {
    const prisma = { user: {} } as unknown as PrismaService;
    const google = {
      isConfigured: () => true,
      verifyIdToken: vi
        .fn()
        .mockResolvedValue({ ...profile, emailVerified: false }),
    } as unknown as GoogleAuthService;

    const service = new AuthService(prisma, makeJwt(), makeConfig('cid'), google);
    await expect(service.loginWithGoogle('token')).rejects.toThrow(
      /not verified/i,
    );
  });

  it('rejects when Google is not configured', async () => {
    const prisma = { user: {} } as unknown as PrismaService;
    const google = {
      isConfigured: () => false,
    } as unknown as GoogleAuthService;

    const service = new AuthService(prisma, makeJwt(), makeConfig(undefined), google);
    await expect(service.loginWithGoogle('token')).rejects.toThrow(
      /not configured/i,
    );
  });

  it('rejects invalid credentials from the verifier', async () => {
    const prisma = { user: {} } as unknown as PrismaService;
    const google = {
      isConfigured: () => true,
      verifyIdToken: vi.fn().mockRejectedValue(new Error('bad token')),
    } as unknown as GoogleAuthService;

    const service = new AuthService(prisma, makeJwt(), makeConfig('cid'), google);
    await expect(service.loginWithGoogle('bad')).rejects.toThrow(/invalid google/i);
  });
});

describe('AuthService.issueExtensionTokenForUser', () => {
  it('signs a long-lived extension token for an authenticated user', async () => {
    const jwt = makeJwt();
    const service = new AuthService(
      {} as PrismaService,
      jwt,
      makeConfig(undefined),
      {} as GoogleAuthService,
    );

    const result = await service.issueExtensionTokenForUser({
      sub: 'u1',
      email: 'user@example.com',
    });

    expect(result.token).toBe('signed-token');
    expect(result.expiresIn).toBe('secret');
    expect(jwt.signAsync).toHaveBeenCalledWith(
      { sub: 'u1', email: 'user@example.com' },
      expect.objectContaining({ secret: 'secret' }),
    );
  });
});
