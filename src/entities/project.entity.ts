import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  OneToMany,
} from 'typeorm';
import { DocumentEntity } from './document.entity';
import { WebhookConfigEntity } from './webhook-config.entity';
import { ActivityLogEntity } from './activity-log.entity';

@Entity('projects')
export class ProjectEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 200 })
  name!: string;

  @Column({ type: 'varchar', length: 200, default: 'Por definir' })
  clientName!: string;

  @Column({ type: 'varchar', length: 60, default: 'SUMA_ALZADA' })
  contractType!: string; // SUMA_ALZADA | PRECIOS_UNITARIOS | ADMINISTRACION_DELEGADA

  @Column({ type: 'varchar', length: 120, default: 'General' })
  specialty!: string;

  @Column({ type: 'varchar', length: 40, default: 'EN_ESTUDIO' })
  status!: string; // EN_ESTUDIO | CONSULTAS_ENVIADAS | COTIZANDO | OFERTADA | ADJUDICADA | DESCARTADA

  // Fechas fatales extraídas automáticamente de Bases Administrativas (para ordenar por urgencia)
  @Column({ type: 'varchar', length: 40, nullable: true })
  nextDeadlineDate!: string | null;

  @Column({ type: 'varchar', length: 120, nullable: true })
  nextDeadlineLabel!: string | null;

  @Column({ type: 'text', default: '[]' })
  deadlinesJson!: string;

  // IDs de otros proyectos/carpetas relacionados (ej: licitaciones anteriores de referencia)
  @Column({ type: 'text', default: '[]' })
  relatedProjectIdsJson!: string;

  // Estado persistido del flujo de estudio (Track 1, Track 3, Challenger, Propuesta)
  @Column({ type: 'text', nullable: true })
  workflowStateJson!: string | null;

  // Vista General / Base de Conocimiento viva del expediente
  @Column({ type: 'text', nullable: true })
  knowledgeBaseJson!: string | null;

  @Column({ type: 'varchar', length: 40, nullable: true })
  knowledgeBaseUpdatedAt!: string | null;

  @Column({ type: 'text', default: '[]' })
  knowledgeBaseHistoryJson!: string;

  // Cuaderno de notas del usuario sobre el expediente
  @Column({ type: 'text', default: '[]' })
  notesJson!: string;

  @OneToMany(() => DocumentEntity, (doc) => doc.project)
  documents!: DocumentEntity[];

  @OneToMany(() => WebhookConfigEntity, (wh) => wh.project)
  webhooks!: WebhookConfigEntity[];

  @OneToMany(() => ActivityLogEntity, (act) => act.project)
  activities!: ActivityLogEntity[];

  @CreateDateColumn()
  createdAt!: Date;

  @UpdateDateColumn()
  updatedAt!: Date;
}
