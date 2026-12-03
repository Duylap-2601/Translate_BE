import { Body, Controller, Get, Post, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ConfigService } from '@nestjs/config';
import {
  CurrentUser,
  type AuthenticatedUser,
} from '../../common/decorators/current-user.decorator.js';
import { Public } from '../../common/decorators/public.decorator.js';
import { AuthService, type AuthResult, type TokenPair } from './auth.service.js';
import { RegisterDto } from './dto/register.dto.js';
import { LoginDto } from './dto/login.dto.js';
import { RefreshTokenDto } from './dto/refresh-token.dto.js';
import { GoogleLoginDto } from './dto/google-login.dto.js';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly config: ConfigService,
  ) {}

  @Public()
  @Post('register')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Register a new user' })
  register(@Body() dto: RegisterDto): Promise<TokenPair> {
    return this.authService.register(dto);
  }

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Log in with email and password' })
  login(@Body() dto: LoginDto): Promise<TokenPair> {
    return this.authService.login(dto);
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Exchange a refresh token for a new token pair' })
  refresh(@Body() dto: RefreshTokenDto): Promise<TokenPair> {
    return this.authService.refresh(dto.refreshToken);
  }

  @Public()
  @Get('config')
  @ApiOperation({ summary: 'Public auth config (e.g. Google client id)' })
  getConfig() {
    return { googleClientId: this.config.get<string>('google.clientId') ?? null };
  }

  @Public()
  @Post('extension-token')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Exchange email/password for a long-lived browser-extension token',
  })
  extensionToken(@Body() dto: LoginDto) {
    return this.authService.issueExtensionToken(dto);
  }

  @ApiBearerAuth()
  @Post('extension-token/session')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Issue a long-lived browser-extension token for the signed-in user',
  })
  extensionTokenFromSession(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.issueExtensionTokenForUser({
      sub: user.id,
      email: user.email,
    });
  }

  @Public()
  @Post('google')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Sign in with a Google ID token' })
  google(@Body() dto: GoogleLoginDto): Promise<AuthResult> {
    return this.authService.loginWithGoogle(dto.credential);
  }
}
