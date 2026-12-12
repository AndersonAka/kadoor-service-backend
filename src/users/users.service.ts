import { Injectable, ConflictException } from '@nestjs/common';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import * as bcrypt from 'bcrypt';

export interface GoogleUserData {
  googleId: string;
  email: string;
  firstName: string;
  lastName: string;
  avatar?: string;
  provider: string;
}

@Injectable()
export class UsersService {
  constructor(
    private prisma: PrismaService,
    private emailService: EmailService,
  ) {}

  async create(createUserDto: CreateUserDto) {
    const email = (createUserDto.email || '').trim().toLowerCase();
    const existingUser = await this.findByEmail(email);

    if (existingUser) {
      if (existingUser.provider === 'google' && !existingUser.password) {
        throw new ConflictException(
          'Cet email est déjà lié à un compte Google. Connectez-vous avec Google.',
        );
      }
      throw new ConflictException(
        'Cet email est déjà utilisé. Connectez-vous ou utilisez un autre email.',
      );
    }

    const hashedPassword = await bcrypt.hash(createUserDto.password, 10);

    const user = await this.prisma.user.create({
      data: {
        ...createUserDto,
        email,
        password: hashedPassword,
        provider: 'local',
      },
    });

    const { password, ...result } = user;

    this.emailService
      .sendWelcomeEmail(result.email, result.firstName || '')
      .catch((err) => console.error('[UsersService] Welcome email error:', err));

    return result;
  }

  /**
   * Crée un utilisateur à partir d'un compte Google
   */
  async createGoogleUser(googleUserData: GoogleUserData) {
    const user = await this.prisma.user.create({
      data: {
        email: googleUserData.email,
        firstName: googleUserData.firstName,
        lastName: googleUserData.lastName,
        googleId: googleUserData.googleId,
        avatar: googleUserData.avatar,
        provider: 'google',
        password: null, // Pas de mot de passe pour les utilisateurs OAuth
      },
    });

    console.log(`[UsersService] Created Google user: ${user.email}, id: ${user.id}`);

    this.emailService
      .sendWelcomeEmail(user.email, user.firstName || '')
      .catch((err) => console.error('[UsersService] Welcome email (Google) error:', err));

    return user;
  }

  /**
   * Lie un compte Google à un utilisateur existant
   */
  async linkGoogleAccount(userId: string, googleId: string, avatar?: string) {
    const user = await this.prisma.user.update({
      where: { id: userId },
      data: {
        googleId,
        avatar: avatar || undefined,
      },
    });

    console.log(`[UsersService] Linked Google account to user: ${user.email}`);
    return user;
  }

  /**
   * Trouve un utilisateur par son ID Google
   */
  async findByGoogleId(googleId: string) {
    return this.prisma.user.findUnique({
      where: { googleId },
    });
  }

  findAll() {
    return this.prisma.user.findMany({
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        role: true,
        avatar: true,
        provider: true,
        createdAt: true,
      },
    });
  }

  async findOne(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
    });
    if (user) {
      const { password, ...result } = user;
      return result;
    }
    return null;
  }

  async findByEmail(email: string) {
    const normalized = (email || '').trim().toLowerCase();
    // Insensible à la casse : les comptes partenaires créés avant normalisation
    // peuvent avoir été stockés avec des majuscules.
    return this.prisma.user.findFirst({
      where: { email: { equals: normalized, mode: 'insensitive' } },
    });
  }

  update(id: string, updateUserDto: UpdateUserDto) {
    return this.prisma.user.update({
      where: { id },
      data: updateUserDto,
    });
  }

  remove(id: string) {
    return this.prisma.user.delete({
      where: { id },
    });
  }
}
