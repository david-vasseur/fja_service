import {
  Body,
  Controller,
  Get,
  Headers,
  Logger,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { AuthService } from './auth.service.js';
import { FingerprintGuard } from './fingerprint.guard.js';

@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(private readonly authService: AuthService) {}

  private assertInternalKey(internalKey: string | undefined, route: string) {
    if (!internalKey || internalKey !== process.env.INTERNAL_API_KEY) {
      this.logger.warn(
        `[BLOCK] Clé interne invalide ou absente sur POST /auth/${route}`,
      );
      throw new UnauthorizedException('Accès interne non autorisé');
    }
  }

  @Post('login-admin')
  async loginAdmin(
    @Headers('x-internal-api-key') internalKey: string,
    @Body() body: { email: string; password: string },
    @Headers('x-client-fingerprint') clientFp = '',
    @Headers('x-forwarded-user-agent') forwardedUa = '',
    @Headers('user-agent') rawUa = '',
    @Headers('x-real-ip') realIp = '',
    @Headers('x-forwarded-for') forwardedFor = '',
  ) {
    this.assertInternalKey(internalKey, 'login-admin');
    const ua = forwardedUa || rawUa;
    const ip = realIp || forwardedFor;

    this.logger.log(
      `[POST /auth/login-admin] email=${body?.email ?? 'vide'} | realIp=${realIp || 'vide'} | xff=${forwardedFor || 'vide'} | fp=${clientFp.slice(0, 8) || 'vide'} | ua=${ua.slice(0, 40)}`,
    );

    return this.authService.loginAdmin(
      body.email,
      body.password,
      clientFp,
      ua,
      ip,
    );
  }

  @Post('login-operation')
  async loginOperation(
    @Headers('x-internal-api-key') internalKey: string,
    @Body() body: { loginId: string; loginPassword: string },
    @Headers('x-client-fingerprint') clientFp = '',
    @Headers('x-forwarded-user-agent') forwardedUa = '',
    @Headers('user-agent') rawUa = '',
    @Headers('x-real-ip') realIp = '',
    @Headers('x-forwarded-for') forwardedFor = '',
  ) {
    this.assertInternalKey(internalKey, 'login-operation');
    const ua = forwardedUa || rawUa;
    const ip = realIp || forwardedFor;

    this.logger.log(
      `[POST /auth/login-operation] loginId=${body?.loginId ?? 'vide'} | realIp=${realIp || 'vide'} | xff=${forwardedFor || 'vide'} | fp=${clientFp.slice(0, 8) || 'vide'} | ua=${ua.slice(0, 40)}`,
    );

    return this.authService.loginOperation(
      body.loginId,
      body.loginPassword,
      clientFp,
      ua,
      ip,
    );
  }

  @Get('me')
  @UseGuards(FingerprintGuard)
  me(@Req() req: Request & { sessionUser?: any }) {
    const s = req.sessionUser;
    this.logger.log(
      `[GET /auth/me] OK role=${s.role} slug=${s.operationSlug ?? 'none'}`,
    );
    return {
      role: s.role === 'ADMIN' ? 'admin' : 'operation',
      operationSlug: s.operationSlug ?? null,
    };
  }

  @Post('logout')
  async logout(
    @Headers('x-internal-api-key') internalKey: string,
    @Headers('x-session-token') rawToken?: string,
  ) {
    this.assertInternalKey(internalKey, 'logout');
    this.logger.log(
      `[POST /auth/logout] tokenPresent=${Boolean(rawToken)}`,
    );
    await this.authService.logout(rawToken);
    return { ok: true };
  }
}
