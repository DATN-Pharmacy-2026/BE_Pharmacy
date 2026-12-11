import { IsEnum } from 'class-validator';

export enum MockPaymentScenario {
  Success = 'SUCCESS',
  Failure = 'FAILURE',
}

export class MockPaymentDto {
  @IsEnum(MockPaymentScenario)
  scenario!: MockPaymentScenario;
}
