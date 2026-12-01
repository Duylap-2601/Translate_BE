import { IsString, MinLength } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class GoogleLoginDto {
  @ApiProperty({
    description: 'The Google ID token (credential) from Google Sign-In',
  })
  @IsString()
  @MinLength(10)
  credential!: string;
}
