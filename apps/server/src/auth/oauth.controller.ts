import { Body, Controller, Get, Headers, HttpCode, Ip, Param, Post, Query, Res } from '@nestjs/common';
import { OAuthService } from './oauth.service.js';

interface RedirectResponse {
  redirect(status: number, url: string): void;
}

interface HeaderResponse {
  setHeader(name: string, value: string): void;
}

@Controller('.well-known')
export class AuthorizationServerMetadataController {
  constructor(private readonly oauth: OAuthService) {}

  @Get('oauth-authorization-server')
  metadata() {
    return this.oauth.authorizationServerMetadata();
  }
}

@Controller('oauth')
export class OAuthController {
  constructor(private readonly oauth: OAuthService) {}

  @Post('register')
  @HttpCode(201)
  register(@Body() body: unknown) {
    return this.oauth.registerClient(body);
  }

  @Get('authorize')
  async authorize(@Query() query: Record<string, unknown>, @Res() res: RedirectResponse): Promise<void> {
    const redirectUrl = await this.oauth.authorize(query);
    res.redirect(302, redirectUrl);
  }

  @Post('login')
  @HttpCode(200)
  async login(
    @Body() body: unknown,
    @Ip() ip: string,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    const result = await this.oauth.login(body, ip);
    res.setHeader('Set-Cookie', result.setCookie);
    return { redirectUrl: result.redirectUrl };
  }

  @Get('request/:reqId')
  requestInfo(@Param('reqId') reqId: string) {
    return this.oauth.getRequest(reqId);
  }

  @Post('consent')
  @HttpCode(200)
  async consent(@Body() body: unknown, @Headers('cookie') cookie: string | undefined) {
    return this.oauth.consent(body, cookie);
  }

  @Post('token')
  @HttpCode(200)
  token(@Body() body: unknown, @Res({ passthrough: true }) res: HeaderResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    return this.oauth.token(body);
  }

  @Post('revoke')
  @HttpCode(200)
  revoke(@Body() body: unknown) {
    return this.oauth.revoke(body);
  }
}
