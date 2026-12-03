import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService, type JwtSignOptions } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../database/prisma.service.js';
import { GoogleAuthService, type GoogleProfile } from './google-auth.service.js';
import type { RegisterDto } from './dto/register.dto.js';
import type { LoginDto } from './dto/login.dto.js';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

export interface AuthResult extends TokenPair {
  isNewUser: boolean;
}

export interface JwtPayload {
  sub: string;
  email: string;
}

const BCRYPT_ROUNDS = 10;

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly google: GoogleAuthService,
  ) {}

  async register(dto: RegisterDto): Promise<TokenPair> {
    const existing = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });
    if (existing) {
      throw new UnauthorizedException('Email already registered');
    }

    const passwordHash = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);
    const user = await this.prisma.user.create({
      data: {
        email: dto.email,
        passwordHash,
        fullName: dto.fullName,
      },
    });

    return this.issueTokens({ sub: user.id, email: user.email });
  }

  async login(dto: LoginDto): Promise<TokenPair> {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });
    if (!user?.passwordHash) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const valid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    return this.issueTokens({ sub: user.id, email: user.email });
  }

  async refresh(refreshToken: string): Promise<TokenPair> {
    let payload: JwtPayload;
    try {
      payload = await this.jwt.verifyAsync<JwtPayload>(refreshToken, {
        secret: this.config.get<string>('jwt.refreshSecret'),
      });
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }

    return this.issueTokens({ sub: payload.sub, email: payload.email });
  }

  /**
   * Verify email/password and issue a long-lived access token for the browser
   * extension. The extension keeps this in chrome.storage; it is a convenience
   * token, so it is issued with a longer lifetime than the normal access token.
   */
  async issueExtensionToken(dto: LoginDto): Promise<{ token: string; expiresIn: string }> {
    const user = await this.prisma.user.findUnique({
      where: { email: dto.email },
    });
    if (!user?.passwordHash) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const valid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    return this.issueExtensionTokenForUser({ sub: user.id, email: user.email });
  }

  /**
   * Issue a long-lived extension token for an already-authenticated user
   * (used to sync web sessions, including Google Sign-In, to the extension).
   */
  async issueExtensionTokenForUser(
    payload: JwtPayload,
  ): Promise<{ token: string; expiresIn: string }> {
    const expiresIn = this.config.get<string>('jwt.extensionExpiresIn') ?? '30d';
    const token = await this.jwt.signAsync(
      { sub: payload.sub, email: payload.email },
      {
        secret: this.config.get<string>('jwt.accessSecret'),
        expiresIn: expiresIn as JwtSignOptions['expiresIn'],
      },
    );

    return { token, expiresIn };
  }

  async loginWithGoogle(credential: string): Promise<AuthResult> {
    if (!this.google.isConfigured()) {
      throw new UnauthorizedException('Google Sign-In is not configured');
    }

    let profile: GoogleProfile;
    try {
      profile = await this.google.verifyIdToken(credential);
    } catch {
      throw new UnauthorizedException('Invalid Google credential');
    }

    if (!profile.emailVerified) {
      throw new UnauthorizedException('Google account email is not verified');
    }

    const user = await this.findOrCreateGoogleUser(profile);
    const tokens = await this.issueTokens({ sub: user.id, email: user.email });

    return { ...tokens, isNewUser: user.isNew };
  }

  private async findOrCreateGoogleUser(
    profile: GoogleProfile,
  ): Promise<{ id: string; email: string; isNew: boolean }> {
    // 1) Already linked by Google ID.
    const byGoogleId = await this.prisma.user.findUnique({
      where: { googleId: profile.googleId },
    });
    if (byGoogleId) {
      return { id: byGoogleId.id, email: byGoogleId.email, isNew: false };
    }

    // 2) Existing email (password account) -> link Google to it.
    const existing = await this.prisma.user.findUnique({
      where: { email: profile.email },
    });
    if (existing) {
      const linked = await this.prisma.user.update({
        where: { id: existing.id },
        data: {
          googleId: profile.googleId,
          avatarUrl: existing.avatarUrl ?? profile.avatarUrl,
        },
      });
      return { id: linked.id, email: linked.email, isNew: false };
    }

    // 3) Brand new Google user.
    const created = await this.prisma.user.create({
      data: {
        email: profile.email,
        fullName: profile.fullName,
        googleId: profile.googleId,
        avatarUrl: profile.avatarUrl,
        passwordHash: null,
      },
    });
    return { id: created.id, email: created.email, isNew: true };
  }

  private async issueTokens(payload: JwtPayload): Promise<TokenPair> {
    const accessExpiresIn = this.config.get<string>(
      'jwt.accessExpiresIn',
    ) as JwtSignOptions['expiresIn'];
    const refreshExpiresIn = this.config.get<string>(
      'jwt.refreshExpiresIn',
    ) as JwtSignOptions['expiresIn'];

    const [accessToken, refreshToken] = await Promise.all([
      this.jwt.signAsync(payload, {
        secret: this.config.get<string>('jwt.accessSecret'),
        expiresIn: accessExpiresIn,
      }),
      this.jwt.signAsync(payload, {
        secret: this.config.get<string>('jwt.refreshSecret'),
        expiresIn: refreshExpiresIn,
      }),
    ]);

    return { accessToken, refreshToken };
  }
}
