import { Controller, Get } from '@nestjs/common';
import { Authz } from '../common/authz/matrix';
import { PublicService } from './public.service';

@Authz('public.read')
@Controller('public')
export class PublicController {
  constructor(private readonly pub: PublicService) {}

  @Get('landing')
  landing() {
    return this.pub.landing();
  }

  @Get('events')
  events() {
    return this.pub.events();
  }
}
