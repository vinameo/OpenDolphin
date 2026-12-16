import { Module } from '@nestjs/common';
import { AdminController } from '../admin/admin.controller.js';
import { AdminService } from '../admin/admin.service.js';
import { DolphinTokenVerifier } from './dolphin-token-verifier.js';
import { LoginThrottleService } from './login-throttle.service.js';
import { AuthorizationServerMetadataController, OAuthController } from './oauth.controller.js';
import { OAuthService } from './oauth.service.js';
import { TokenService } from './token.service.js';

@Module({
  controllers: [AuthorizationServerMetadataController, OAuthController, AdminController],
  providers: [LoginThrottleService, OAuthService, AdminService, TokenService, DolphinTokenVerifier],
  exports: [OAuthService, TokenService, DolphinTokenVerifier],
})
export class AuthModule {}
