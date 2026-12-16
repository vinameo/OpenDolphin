import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Ip,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { AdminService } from './admin.service.js';

interface HeaderResponse {
  setHeader(name: string, value: string): void;
}

function setNoStore(res: HeaderResponse): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
}

@Controller('api/admin')
export class AdminController {
  constructor(private readonly admin: AdminService) {}

  @Post('login')
  @HttpCode(200)
  async login(
    @Body() body: unknown,
    @Ip() ip: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    setNoStore(res);
    this.admin.assertAdminPost(headers);
    const result = await this.admin.login(body, ip);
    res.setHeader('Set-Cookie', result.setCookie);
    return { user: result.user, expiresAt: result.expiresAt };
  }

  @Post('logout')
  @HttpCode(200)
  async logout(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    setNoStore(res);
    this.admin.assertAdminPost(headers);
    const result = await this.admin.logout(headers);
    res.setHeader('Set-Cookie', result.clearCookie);
    return { ok: true };
  }

  @Get('session')
  async session(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    setNoStore(res);
    return this.admin.currentSession(headers);
  }

  @Get('overview')
  async overview(
    @Query() query: Record<string, unknown>,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    setNoStore(res);
    await this.admin.currentSession(headers);
    return this.admin.overview(query);
  }

  @Get('sessions/:sessionId')
  async detail(
    @Param('sessionId') sessionId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    setNoStore(res);
    await this.admin.currentSession(headers);
    return this.admin.sessionDetail(sessionId);
  }

  @Post('sessions/:sessionId/release')
  @HttpCode(200)
  async release(
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    setNoStore(res);
    this.admin.assertAdminPost(headers);
    await this.admin.currentSession(headers);
    return this.admin.releaseSession(sessionId, body);
  }

  @Post('sessions/:sessionId/resume')
  @HttpCode(200)
  async resume(
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    setNoStore(res);
    this.admin.assertAdminPost(headers);
    await this.admin.currentSession(headers);
    return this.admin.resumeSession(sessionId, body);
  }

  @Post('sessions/:sessionId/drop')
  @HttpCode(200)
  async drop(
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    setNoStore(res);
    this.admin.assertAdminPost(headers);
    await this.admin.currentSession(headers);
    return this.admin.dropSession(sessionId, body);
  }

  @Post('grants/:grantId/revoke')
  @HttpCode(200)
  async revokeGrant(
    @Param('grantId') grantId: string,
    @Body() body: unknown,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Res({ passthrough: true }) res: HeaderResponse,
  ) {
    setNoStore(res);
    this.admin.assertAdminPost(headers);
    await this.admin.currentSession(headers);
    return this.admin.revokeGrant(grantId, body);
  }
}
