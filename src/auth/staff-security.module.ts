import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { CommonModule } from '../common/common.module';
import { validate } from '../config/env.validation';
import { DatabaseModule } from '../database/database.module';
import { MailModule } from '../mail/mail.module';
import { StaffSecurityAdminService } from './staff-security-admin.service';
import { StaffSecurityService } from './staff-security.service';

/** Módulo enxuto para o comando operacional (sem HTTP, sem AuthModule). */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, expandVariables: true, validate }),
    DatabaseModule,
    CommonModule,
    MailModule,
  ],
  providers: [StaffSecurityService, StaffSecurityAdminService],
  exports: [StaffSecurityAdminService],
})
export class StaffSecurityModule {}
