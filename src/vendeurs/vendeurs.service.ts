import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CryptoService } from '../common/crypto.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

export interface UpsertVendeurDto {
  prenom: string;
  nom: string;
  email?: string | null;
  telephone?: string | null;
  adresse?: string | null;
  codePostal?: string | null;
  ville?: string | null;
  dateNaissance?: string | null;
  lieuNaissance?: string | null;
  nationalite?: string | null;
  nir?: string | null; // Reçu en clair depuis la Server Action, chiffré avant stockage
  tauxCommissionBase?: number;
  fraisJournalierDef?: number;
  actif?: boolean;
}

@Injectable()
export class VendeursService {
  private readonly logger = new Logger(VendeursService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
  ) {}

  private cleanString(value: string | null | undefined): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private describeNirInput(nir: string | null | undefined): string {
    if (nir === undefined) return 'absent';
    if (nir === null) return 'null';
    if (typeof nir !== 'string') return `type-invalide(${typeof nir})`;
    const trimmed = nir.trim();
    if (!trimmed) return 'vide';
    if (trimmed.includes('•') || trimmed.includes('*')) return 'masque-ignore';
    return `fourni(len=${trimmed.length})`;
  }

  private encryptNirSafe(rawNir: string, context: string) {
    try {
      const result = this.crypto.encryptNir(rawNir);
      this.logger.log(
        `[${context}] NIR chiffré OK | last4=${result.nirLast4 ?? 'none'} | encryptedLen=${result.nirEncrypted?.length ?? 0}`,
      );
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`[${context}] Échec encryptNir : ${msg}`);
      throw new InternalServerErrorException(
        'Erreur lors du chiffrement du numéro de sécurité sociale',
      );
    }
  }

  private sanitizeVendeur(v: any) {
    const { nirEncrypted, ...rest } = v;
    return {
      ...rest,
      hasNir: Boolean(nirEncrypted),
      nirMasque: v.nirLast4 ? `••••••••••• ${v.nirLast4}` : null,
    };
  }

  async findAll() {
    const list = await this.prisma.vendeur.findMany({
      orderBy: [{ actif: 'desc' }, { nom: 'asc' }, { prenom: 'asc' }],
    });
    return list.map((v) => this.sanitizeVendeur(v));
  }

  async findOneForContract(id: string) {
    const v = await this.prisma.vendeur.findUnique({ where: { id } });
    if (!v) {
      this.logger.warn(`[CONTRAT DATA] Vendeur introuvable id=${id}`);
      throw new NotFoundException('Vendeur introuvable');
    }

    const { nirEncrypted, ...rest } = v;
    let nir = '';

    if (nirEncrypted) {
      try {
        nir = this.crypto.decryptNir(nirEncrypted);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(`[CONTRAT DATA] Échec decryptNir id=${id} : ${msg}`);
        throw new InternalServerErrorException(
          'Impossible de déchiffrer le numéro de sécurité sociale',
        );
      }
    }

    this.logger.log(
      `[CONTRAT DATA] id=${id} | hasNir=${Boolean(nirEncrypted)} | last4=${v.nirLast4 ?? 'none'}`,
    );

    return {
      ...rest,
      nir,
    };
  }

  async create(dto: UpsertVendeurDto) {
    const prenom = this.cleanString(dto.prenom);
    const nom = this.cleanString(dto.nom);

    if (!prenom || !nom) {
      this.logger.warn('[CREATE] Rejeté : prénom ou nom manquant');
      throw new BadRequestException('Prénom et nom requis');
    }

    const nirState = this.describeNirInput(dto.nir);
    this.logger.log(
      `[CREATE] nom=${nom.toUpperCase()} prenom=${prenom} | nir=${nirState}`,
    );

    const trimmedNir = this.cleanString(dto.nir);
    const nirData =
      trimmedNir && !trimmedNir.includes('•') && !trimmedNir.includes('*')
        ? this.encryptNirSafe(trimmedNir, 'CREATE')
        : { nirEncrypted: null, nirLast4: null };

    const created = await this.prisma.vendeur.create({
      data: {
        prenom,
        nom: nom.toUpperCase(),
        email: this.cleanString(dto.email),
        telephone: this.cleanString(dto.telephone),
        adresse: this.cleanString(dto.adresse),
        codePostal: this.cleanString(dto.codePostal),
        ville: this.cleanString(dto.ville),
        dateNaissance: this.cleanString(dto.dateNaissance),
        lieuNaissance: this.cleanString(dto.lieuNaissance),
        nationalite: this.cleanString(dto.nationalite) ?? 'Française',
        nirEncrypted: nirData.nirEncrypted,
        nirLast4: nirData.nirLast4,
        tauxCommissionBase: dto.tauxCommissionBase ?? 5,
        fraisJournalierDef: dto.fraisJournalierDef ?? 80,
        actif: dto.actif ?? true,
      },
    });

    this.logger.log(
      `[CREATE] Succès id=${created.id} | hasNir=${Boolean(created.nirEncrypted)} | last4=${created.nirLast4 ?? 'none'}`,
    );

    return this.sanitizeVendeur(created);
  }

  async update(id: string, dto: Partial<UpsertVendeurDto>) {
    const nirState = this.describeNirInput(dto.nir);
    this.logger.log(
      `[UPDATE] id=${id} | keys=[${Object.keys(dto ?? {}).join(',')}] | nir=${nirState}`,
    );

    const existing = await this.prisma.vendeur.findUnique({ where: { id } });
    if (!existing) {
      this.logger.warn(`[UPDATE] Vendeur introuvable id=${id}`);
      throw new NotFoundException('Vendeur introuvable');
    }

    let nirUpdate: { nirEncrypted?: string | null; nirLast4?: string | null } =
      {};

    const trimmedNir = this.cleanString(dto.nir);
    if (trimmedNir && !trimmedNir.includes('•') && !trimmedNir.includes('*')) {
      nirUpdate = this.encryptNirSafe(trimmedNir, `UPDATE:${id}`);
    } else if (dto.nir !== undefined) {
      this.logger.log(
        `[UPDATE] id=${id} | NIR conservé tel quel (reçu=${nirState}, existantLast4=${existing.nirLast4 ?? 'none'})`,
      );
    }

    const prenom = this.cleanString(dto.prenom);
    const nom = this.cleanString(dto.nom);

    const updated = await this.prisma.vendeur.update({
      where: { id },
      data: {
        ...(prenom ? { prenom } : {}),
        ...(nom ? { nom: nom.toUpperCase() } : {}),
        ...(dto.email !== undefined && {
          email: this.cleanString(dto.email),
        }),
        ...(dto.telephone !== undefined && {
          telephone: this.cleanString(dto.telephone),
        }),
        ...(dto.adresse !== undefined && {
          adresse: this.cleanString(dto.adresse),
        }),
        ...(dto.codePostal !== undefined && {
          codePostal: this.cleanString(dto.codePostal),
        }),
        ...(dto.ville !== undefined && {
          ville: this.cleanString(dto.ville),
        }),
        ...(dto.dateNaissance !== undefined && {
          dateNaissance: this.cleanString(dto.dateNaissance),
        }),
        ...(dto.lieuNaissance !== undefined && {
          lieuNaissance: this.cleanString(dto.lieuNaissance),
        }),
        ...(dto.nationalite !== undefined && {
          nationalite: this.cleanString(dto.nationalite) ?? 'Française',
        }),
        ...nirUpdate,
        ...(dto.tauxCommissionBase !== undefined && {
          tauxCommissionBase: dto.tauxCommissionBase,
        }),
        ...(dto.fraisJournalierDef !== undefined && {
          fraisJournalierDef: dto.fraisJournalierDef,
        }),
        ...(dto.actif !== undefined && { actif: dto.actif }),
      },
    });

    this.logger.log(
      `[UPDATE] Succès id=${id} | hasNir=${Boolean(updated.nirEncrypted)} | last4=${updated.nirLast4 ?? 'none'}`,
    );

    return this.sanitizeVendeur(updated);
  }

  async remove(id: string) {
    const countAff = await this.prisma.affectationVendeur.count({
      where: { vendeurId: id },
    });
    if (countAff > 0) {
      this.logger.warn(
        `[DELETE] Refusé id=${id} : ${countAff} affectation(s) liée(s)`,
      );
      throw new BadRequestException(
        'Ce vendeur est affecté à une ou plusieurs opérations. Désactivez-le plutôt que de le supprimer.',
      );
    }

    await this.prisma.vendeur.delete({ where: { id } });
    this.logger.log(`[DELETE] Succès id=${id}`);
    return { ok: true };
  }
}
