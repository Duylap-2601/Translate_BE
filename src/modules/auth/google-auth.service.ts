import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OAuth2Client } from 'google-auth-library';

export interface GoogleProfile {
  googleId: string;
  email: string;
  emailVerified: boolean;
  fullName: string;
  avatarUrl?: string;
}

/**
 * Verifies Google Identity Services ID tokens (the `credential` returned by
 * Google Sign-In on the frontend). No redirect/secret flow needed for SPAs.
 */
@Injectable()
export class GoogleAuthService {
  private readonly logger = new Logger(GoogleAuthService.name);
  private readonly client: OAuth2Client;

  constructor(private readonly config: ConfigService) {
    this.client = new OAuth2Client(this.config.get<string>('google.clientId'));
  }

  isConfigured(): boolean {
    return Boolean(this.config.get<string>('google.clientId'));
  }

  async verifyIdToken(idToken: string): Promise<GoogleProfile> {
    const clientId = this.config.get<string>('google.clientId');
    if (!clientId) {
      throw new Error(
        'Google Sign-In is not configured (missing GOOGLE_CLIENT_ID)',
      );
    }

    const ticket = await this.client.verifyIdToken({
      idToken,
      audience: clientId,
    });

    const payload = ticket.getPayload();
    if (!payload?.sub || !payload.email) {
      throw new Error('Google token is missing required claims');
    }

    return {
      googleId: payload.sub,
      email: payload.email.toLowerCase(),
      emailVerified: payload.email_verified ?? false,
      fullName: payload.name?.trim() || payload.email.split('@')[0],
      avatarUrl: payload.picture,
    };
  }
}
