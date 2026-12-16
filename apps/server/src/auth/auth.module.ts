import { Module } from '@nestjs/common';
import { DolphinTokenVerifier } from './dolphin-token-verifier.js';
import { LoginThrottleService } from './login-throttle.service.js';
import { AuthorizationServerMetadataController, OAuthController } from './oauth.controller.js';
import { OAuthService } from './oauth.service.js';
import { TokenService } from './token.service.js';

@Module({
  controllers: [AuthorizationServerMetadataController, OAuthController],
  providers: [LoginThrottleService, OAuthService, TokenService, DolphinTokenVerifier],
  exports: [OAuthService, TokenService, DolphinTokenVerifier],
})
export class AuthModule {}
