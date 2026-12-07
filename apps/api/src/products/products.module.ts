import { Module, forwardRef } from '@nestjs/common';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';
import { ProductArchiveService } from './product-archive';
import { ProductMergeService } from './product-merge';
import { ProductBarcodeService } from './product-barcodes';
import { ProductAttributeService } from './product-attributes';
import { ProductMedicationLinkService } from './product-medication-link';
import { MedicationEquivalenceService } from './medication-equivalence.service';
import { CatalogSearchService } from './catalog-search.service';
import { ReferenceDataService } from './reference-data.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuthModule } from '../auth/auth.module';
import { InventoryAgingModule } from '../inventory-aging/inventory-aging.module';

@Module({
  imports: [forwardRef(() => AuthModule), InventoryAgingModule],
  controllers: [ProductsController],
  providers: [ProductsService, ProductArchiveService, ProductBarcodeService, ProductAttributeService, ProductMedicationLinkService, ProductMergeService, MedicationEquivalenceService, CatalogSearchService, ReferenceDataService, PrismaService],
  exports: [ProductsService],
})
export class ProductsModule {}
