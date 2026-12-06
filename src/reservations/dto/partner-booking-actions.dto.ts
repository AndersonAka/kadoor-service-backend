import { IsArray, IsOptional, IsString, ArrayMinSize, ArrayMaxSize } from 'class-validator';

export class ProposeAlternativesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsString({ each: true })
  alternativeIds: string[];

  @IsOptional()
  @IsString()
  message?: string;
}

export class AcceptAlternativeDto {
  @IsString()
  alternativeId: string;
}
