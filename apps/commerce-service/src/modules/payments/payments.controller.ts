import {
  Body,
  Controller,
  ExecutionContext,
  ForbiddenException,
  Get,
  HttpCode,
  Post,
  Param,
  ParseUUIDPipe,
  Patch,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  AuthenticatedUser,
  JwtAuthGuard,
  Permissions,
  PermissionsGuard,
} from '@app/auth';
import { Request } from 'express';
import { QueryPaymentsDto } from './dto/query-payments.dto';
import { UpdatePaymentStatusDto } from './dto/update-payment-status.dto';
import { MockPaymentDto } from './dto/mock-payment.dto';
import { MockPaymentService } from './mock-payment.service';
import { PaymentsService } from './payments.service';

@ApiTags('payments')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('api/payments')
export class PaymentsController {
  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly mockPaymentService: MockPaymentService,
  ) {}

  @Post('orders/:orderId/mock-attempts')
  @HttpCode(200)
  @Permissions('customer.payment.create')
  @UseGuards({
    canActivate(context: ExecutionContext) {
      const { user } = context
        .switchToHttp()
        .getRequest<{ user?: AuthenticatedUser }>();
      if (!user?.permissions.includes('customer.payment.create')) {
        throw new ForbiddenException('Insufficient permissions');
      }
      return true;
    },
  })
  mockAttempt(
    @Param('orderId', new ParseUUIDPipe({ version: '4' })) orderId: string,
    @Body() dto: MockPaymentDto,
    @Req() req: Request & { user?: AuthenticatedUser },
  ) {
    return this.mockPaymentService.attempt(
      orderId.toLowerCase(),
      req.user?.id,
      dto.scenario,
      req.get('x-correlation-id') ?? req.get('x-request-id'),
    );
  }

  @Get()
  @Permissions('payment.view')
  findAll(@Query() query: QueryPaymentsDto, @Req() req: Request) {
    return this.paymentsService.findAll(query, req);
  }

  @Get('order/:onlineOrderId')
  @Permissions('payment.view|customer.payment.view_self')
  findByOrder(
    @Param('onlineOrderId', new ParseUUIDPipe()) onlineOrderId: string,
    @Req() req: Request,
  ) {
    return this.paymentsService.findByOrder(onlineOrderId, req);
  }

  @Get(':id')
  @Permissions('payment.view|customer.payment.view_self')
  findOne(@Param('id', new ParseUUIDPipe()) id: string, @Req() req: Request) {
    return this.paymentsService.findOne(id, req);
  }

  @Patch(':id/status')
  @Permissions('payment.update')
  updateStatus(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdatePaymentStatusDto,
  ) {
    return this.paymentsService.updateStatus(id, dto);
  }
}
