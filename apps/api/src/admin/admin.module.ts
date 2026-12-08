import { Module } from "@nestjs/common";
import { UsersController, UsersService } from "./users.controller";
import { ProvidersController } from "./providers.controller";
import { ProvidersService } from "./providers.service";
import { RoutesController } from "./routes.controller";

@Module({
  controllers: [UsersController, ProvidersController, RoutesController],
  providers: [UsersService, ProvidersService],
})
export class AdminModule {}