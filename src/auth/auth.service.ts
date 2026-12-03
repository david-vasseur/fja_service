import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  OnModuleDestroy,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import * as bcrypt from 'bcrypt';
import { Redis } from 'ioredis';
import { PrismaService } from '../prisma/prisma.service.js';
import { UserRole } from '../generated/prisma/browser.js';

export const SESSION_COOKIE_NAME = 'fja_session';
export const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

const RL_WINDOW_SEC = 15 * 60; // 15 minutes
const RL_MAX_IP_FAILS = 10;
const RL_MAX_ID_FAILS = 5;

@Injectable()
export class AuthService implements OnModuleDestroy {
  private readonly logger = new Logger(AuthService.name);
  private readonly redis: Redis;
  private readonly fingerprintSalt: string;

  constructor(private readonly prisma: PrismaService) {
    if (!process.env.FINGERPRINT_SALT) {
      this.logger.warn(
        '[CONFIG] FINGERPRINT_SALT absent du .env — utilisation du sel par défaut (à définir en prod !)',
      );
    }
    this.fingerprintSalt = process.env.FINGERPRINT_SALT || 'fja-default-salt';

    const redisHost = process.env.REDIS_HOST || 'redis';
    const redisPort = Number(process.env.REDIS_PORT) || 6379;
    const hasPassword = Boolean(process.env.REDIS_PASSWORD);

    this.logger.log(
      `[REDIS] Initialisation vers ${redisHost}:${redisPort} (auth=${hasPassword})`,
    );

    this.redis = new Redis({
      host: redisHost,
      port: redisPort,
      password: process.env.REDIS_PASSWORD || undefined,
      maxRetriesPerRequest: 2,
      enableOfflineQueue: false,
    });

    this.redis.on('ready', () => {
      this.logger.log('[REDIS] Connecté et prêt (READY)');
    });

    this.redis.on('error', (err) => {
      this.logger.error(`[REDIS] Erreur : ${err.message}`);
    });

    this.redis.on('close', () => {
      this.logger.warn('[REDIS] Connexion fermée');
    });
  }

  async onModuleDestroy() {
    await this.redis.quit().catch(() => null);
  }

  hashValue(raw: string): string {
    return crypto.createHash('sha256').update(raw).digest('hex');
  }

  computeFingerprintHash(clientFp: string, userAgent: string): string {
    return this.hashValue(`${this.fingerprintSalt}:${clientFp}:${userAgent}`);
  }

  // --- Anti brute-force Redis ---

  private normalizeIp(ip?: string): string {
    const clean = (ip || '').split(',')[0]?.trim() || '';
    return clean && clean !== 'unknown' ? clean : '';
  }

  private async assertNotRateLimited(identifier: string, ipAddress?: string) {
    const cleanId = this.hashValue(identifier.trim().toLowerCase());
    const cleanIp = this.normalizeIp(ipAddress);

    if (!cleanIp) {
      this.logger.warn(
        `[RL] Aucune IP client reçue pour id=${identifier} (vérifier backend.ts et Nginx)`,
      );
    }

    try {
      const [idFails, ipFails] = await Promise.all([
        this.redis.get(`fja:rl:id:${cleanId}`),
        cleanIp ? this.redis.get(`fja:rl:ip:${cleanIp}`) : Promise.resolve(null),
      ]);

      const nbId = Number(idFails) || 0;
      const nbIp = Number(ipFails) || 0;

      this.logger.log(
        `[RL CHECK] id=${identifier} (${nbId}/${RL_MAX_ID_FAILS}) | ip=${cleanIp || 'none'} (${nbIp}/${RL_MAX_IP_FAILS})`,
      );

      if (nbId >= RL_MAX_ID_FAILS || (cleanIp && nbIp >= RL_MAX_IP_FAILS)) {
        this.logger.warn(
          `[RL BLOCKED] 429 déclenché pour id=${identifier} | ip=${cleanIp || 'none'}`,
        );
        throw new HttpException(
          'Trop de tentatives. Réessayez dans 15 minutes.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this.logger.error(`[RL] Lecture Redis impossible : ${String(err)}`);
    }
  }

  private async recordLoginFailure(identifier: string, ipAddress?: string) {
    const cleanId = this.hashValue(identifier.trim().toLowerCase());
    const cleanIp = this.normalizeIp(ipAddress);

    try {
      const pipeline = this.redis.pipeline();
      pipeline.incr(`fja:rl:id:${cleanId}`);
      pipeline.expire(`fja:rl:id:${cleanId}`, RL_WINDOW_SEC, 'NX');

      if (cleanIp) {
        pipeline.incr(`fja:rl:ip:${cleanIp}`);
        pipeline.expire(`fja:rl:ip:${cleanIp}`, RL_WINDOW_SEC, 'NX');
      }

      const res = await pipeline.exec();
      const newIdCount = res?.[0]?.[1];
      const newIpCount = cleanIp ? res?.[2]?.[1] : 'n/a';

      this.logger.warn(
        `[RL FAIL] Échec enregistré -> id=${identifier} (${newIdCount}/${RL_MAX_ID_FAILS}) | ip=${cleanIp || 'none'} (${newIpCount}/${RL_MAX_IP_FAILS})`,
      );
    } catch (err) {
      this.logger.error(`[RL] Écriture Redis impossible : ${String(err)}`);
    }
  }

  private async clearIdentifierFailures(identifier: string) {
    const cleanId = this.hashValue(identifier.trim().toLowerCase());
    try {
      await this.redis.del(`fja:rl:id:${cleanId}`);
      this.logger.log(`[RL RESET] Compteur réinitialisé pour id=${identifier}`);
    } catch (err) {
      this.logger.error(`[RL] Reset Redis impossible : ${String(err)}`);
    }
  }

  // --- Connexions ---

  async loginAdmin(
    email: string,
    password: string,
    clientFp: string,
    userAgent: string,
    ipAddress?: string,
  ) {
    const cleanEmail = email.trim().toLowerCase();
    await this.assertNotRateLimited(cleanEmail, ipAddress);

    const admin = await this.prisma.admin.findUnique({
      where: { email: cleanEmail },
    });

    if (!admin) {
      this.logger.warn(`[LOGIN ADMIN] Échec : compte introuvable (${cleanEmail})`);
      await this.recordLoginFailure(cleanEmail, ipAddress);
      throw new UnauthorizedException('Identifiant ou mot de passe incorrect');
    }

    const validPwd = await bcrypt.compare(password, admin.passwordHash);
    if (!validPwd) {
      this.logger.warn(`[LOGIN ADMIN] Échec : mauvais mot de passe (${cleanEmail})`);
      await this.recordLoginFailure(cleanEmail, ipAddress);
      throw new UnauthorizedException('Identifiant ou mot de passe incorrect');
    }

    await this.clearIdentifierFailures(cleanEmail);

    const token = await this.createSession({
      role: UserRole.ADMIN,
      adminId: admin.id,
      clientFp,
      userAgent,
      ipAddress: this.normalizeIp(ipAddress) || undefined,
    });

    this.logger.log(
      `[LOGIN ADMIN] Succès email=${admin.email} | ip=${this.normalizeIp(ipAddress) || 'none'}`,
    );

    return {
      token,
      user: {
        role: 'admin' as const,
        email: admin.email,
        nom: admin.nom,
      },
    };
  }

  async loginOperation(
    loginId: string,
    loginPassword: string,
    clientFp: string,
    userAgent: string,
    ipAddress?: string,
  ) {
    const cleanLoginId = loginId.trim();
    await this.assertNotRateLimited(cleanLoginId, ipAddress);

    const operation = await this.prisma.operation.findUnique({
      where: { loginId: cleanLoginId },
    });

    if (!operation) {
      this.logger.warn(
        `[LOGIN OP] Échec : loginId introuvable (${cleanLoginId})`,
      );
      await this.recordLoginFailure(cleanLoginId, ipAddress);
      throw new UnauthorizedException('Identifiant ou mot de passe incorrect');
    }

    if (operation.loginPassword !== loginPassword) {
      this.logger.warn(
        `[LOGIN OP] Échec : mauvais mot de passe pour slug=${operation.slug}`,
      );
      await this.recordLoginFailure(cleanLoginId, ipAddress);
      throw new UnauthorizedException('Identifiant ou mot de passe incorrect');
    }

    await this.clearIdentifierFailures(cleanLoginId);

    const token = await this.createSession({
      role: UserRole.OPERATION,
      operationSlug: operation.slug,
      clientFp,
      userAgent,
      ipAddress: this.normalizeIp(ipAddress) || undefined,
    });

    this.logger.log(
      `[LOGIN OP] Succès slug=${operation.slug} | ip=${this.normalizeIp(ipAddress) || 'none'}`,
    );

    return {
      token,
      user: {
        role: 'operation' as const,
        operationSlug: operation.slug,
        nomOperation: operation.nomOperation,
      },
    };
  }

  // --- Sessions ---

  private async createSession(params: {
    role: UserRole;
    adminId?: string;
    operationSlug?: string;
    clientFp: string;
    userAgent: string;
    ipAddress?: string;
  }): Promise<string> {
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = this.hashValue(rawToken);
    const fingerprintHash = this.computeFingerprintHash(
      params.clientFp,
      params.userAgent,
    );
    const now = new Date();

    await this.prisma.sessionFingerprint.create({
      data: {
        tokenHash,
        fingerprintHash,
        role: params.role,
        adminId: params.adminId,
        operationSlug: params.operationSlug,
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
        lastActivityAt: now,
        expiresAt: new Date(now.getTime() + INACTIVITY_TIMEOUT_MS),
      },
    });

    this.logger.log(
      `[SESSION CREATE] token=${tokenHash.slice(0, 8)}... | role=${params.role} | fpHash=${fingerprintHash.slice(0, 8)}...`,
    );

    return rawToken;
  }

  async validateSession(rawToken: string, clientFp: string, userAgent: string) {
    const tokenHash = this.hashValue(rawToken);
    const session = await this.prisma.sessionFingerprint.findUnique({
      where: { tokenHash },
    });

    if (!session) {
      this.logger.warn(
        `[SESSION DENY] Introuvable en BDD (token=${tokenHash.slice(0, 8)}...)`,
      );
      throw new UnauthorizedException('Session introuvable');
    }

    const now = Date.now();
    const inactiveDuration = now - session.lastActivityAt.getTime();

    if (
      inactiveDuration > INACTIVITY_TIMEOUT_MS ||
      session.expiresAt.getTime() < now
    ) {
      this.logger.warn(
        `[SESSION EXPIRED] token=${tokenHash.slice(0, 8)}... | inactif=${Math.round(inactiveDuration / 1000)}s`,
      );
      await this.prisma.sessionFingerprint.deleteMany({
        where: { id: session.id },
      });
      throw new UnauthorizedException('Session expirée après inactivité');
    }

    const expectedFpHash = this.computeFingerprintHash(clientFp, userAgent);
    if (session.fingerprintHash !== expectedFpHash) {
      this.logger.warn(
        `[SESSION FP MISMATCH] token=${tokenHash.slice(0, 8)}... | attendu=${session.fingerprintHash.slice(0, 8)} != recu=${expectedFpHash.slice(0, 8)} | clientFp=${clientFp.slice(0, 8)} | ua=${userAgent.slice(0, 40)}`,
      );
      await this.prisma.sessionFingerprint.deleteMany({
        where: { id: session.id },
      });
      throw new UnauthorizedException('Empreinte navigateur non reconnue');
    }

    // Prolonge la session de 10 minutes à chaque requête valide
    const updated = await this.prisma.sessionFingerprint.update({
      where: { id: session.id },
      data: {
        lastActivityAt: new Date(now),
        expiresAt: new Date(now + INACTIVITY_TIMEOUT_MS),
      },
    });

    this.logger.log(
      `[SESSION OK] token=${tokenHash.slice(0, 8)}... | role=${session.role} | inactif=${Math.round(inactiveDuration / 1000)}s | prolongée +10m`,
    );

    return updated;
  }

  async logout(rawToken?: string) {
    if (!rawToken) return;
    const tokenHash = this.hashValue(rawToken);
    const { count } = await this.prisma.sessionFingerprint.deleteMany({
      where: { tokenHash },
    });
    this.logger.log(
      `[LOGOUT] token=${tokenHash.slice(0, 8)}... | supprimées=${count}`,
    );
  }
}
