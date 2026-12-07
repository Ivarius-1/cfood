import { Body, Controller, Post, Get } from '@nestjs/common';
import { FoodService } from './food.service.js';
import { userDto } from '../users/dto/cardId.dto.js';

@Controller('food')
export class FoodController {
  constructor(private readonly foodService: FoodService) {}
  @Post('register')
  async register(@Body() dto: userDto) {
    const result = await this.foodService.registerFood(dto)

    return { ...result }
  }

  @Get('status')
  async getStatus() {
    return this.foodService.getServiceStatus()
  }
}
