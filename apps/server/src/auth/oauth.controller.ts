import { Body, Controller, Get, Headers, HttpCode, Ip, Param, Post, Query, Res } from '@nestjs/common';
import { OAuthService } from './oauth.service.js';

interface RedirectResponse {
  redirect(status: number, url: string): void;
  setHeader(name: string, value: string): void;
}

interface HeaderResponse {
  setHeader(name: string, value: string): void;
}

function setNoStore(res: HeaderResponse): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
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
  register(
    @Body() body: unknown,
    @Ip() ip: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    setNoStore(res);
    this.oauth.assertJsonPost(headers);
    return this.oauth.registerClient(body, ip);
  }

  @Get('authorize')
  async authorize(
    @Query() query: Record<string, unknown>,
    @Ip() ip: string,
    @Res() res: RedirectResponse,
  ): Promise<void> {
    setNoStore(res);
    const redirectUrl = await this.oauth.authorize(query, ip);
    res.redirect(302, redirectUrl);
  }

  @Post('login')
  @HttpCode(200)
  async login(
    @Body() body: unknown,
    @Ip() ip: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    setNoStore(res);
    this.oauth.assertJsonPost(headers);
    const result = await this.oauth.login(body, ip);
    res.setHeader('Set-Cookie', result.setCookie);
    return { redirectUrl: result.redirectUrl };
  }

  @Get('request/:reqId')
  requestInfo(
    @Param('reqId') reqId: string,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    setNoStore(res);
    return this.oauth.getRequest(reqId);
  }

  @Post('consent')
  @HttpCode(200)
  async consent(
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    setNoStore(res);
    this.oauth.assertJsonPost(headers);
    const cookie = typeof headers.cookie === 'string' ? headers.cookie : undefined;
    const result = await this.oauth.consent(body, cookie);
    res.setHeader('Set-Cookie', result.clearCookie);
    return { redirectUrl: result.redirectUrl };
  }

  @Post('token')
  @HttpCode(200)
  token(
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    setNoStore(res);
    this.oauth.assertAllowedPostOrigin(headers);
    return this.oauth.token(body);
  }

  @Post('revoke')
  @HttpCode(200)
  revoke(
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    setNoStore(res);
    this.oauth.assertAllowedPostOrigin(headers);
    return this.oauth.revoke(body);
  }
}
